import assert from "node:assert/strict";
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { canonicalize, contentHash, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { kitListing, kitSeller } from "../fixtures/kit-listing.js";
import { bindingFor, dids, maps, registeredDeal, vector } from "../fixtures/current-evidence.js";
import { commitmentProof, fixtureCommitments } from "../fixtures/commitment-proof.js";
import { verifyDeal, verifyDealEvidence } from "../../src/components/verify-deal-evidence.js";
import { indexRegistration } from "../../src/catalog/indexer.js";
import { loadScanState } from "../../src/catalog/store.js";
import { refsPassStrictPolicy } from "../../src/catalog/bundlePolicy.js";
import { listingEvidence } from "../../src/catalog/indexedListing.js";
import { legacyListingHash } from "../../src/catalog/legacyListingHash.js";
import type { BundleVerification } from "@kynesyslabs/dacs";
import { signedRailSnapshot } from "../signed-rail-snapshot.js";
import { createBuildListingPost } from "../../src/catalog/buildListing.js";
import { deriveStorageAddress } from "../../src/catalog/chain.js";
import { listingCreateProof } from "../../src/catalog/rigListingCreate.js";
import { verifyAnchoredListingResult, verifyListing, verifyReferencedListing, verifyStoredListing } from "../../src/catalog/listingVerification.js";
import { servedCatalogChain } from "../../src/catalog/chainGate.js";
import { catalogJson } from "../../src/catalog/http.js";
import { directoryRig } from "../../src/catalog/rig.js";
import { listingSummarySchema, openApiDocument } from "../../src/catalog/contracts.js";
import { GET as manifest } from "../../app/.well-known/dacs-directory.json/route.js";
import { GET as listings } from "../../app/api/dacs/listings/route.js";
import { GET as artifact } from "../../app/api/dacs/artifact/route.js";
import { GET as health } from "../../app/api/health/route.js";
import { GET as openApi } from "../../app/openapi.json/route.js";
import { GET as listingSchema } from "../../app/schemas/listing-summary.v2.schema.json/route.js";
import { GET as listingSchemaRedirect } from "../../app/schemas/listing-summary.schema.json/route.js";

const stamp = directoryRig()!.stamp;
assert.equal(stamp.hash, process.env.EXPECTED_HASH);
assert.equal(stamp.pinVersion, "rig/" + stamp.hash);
assert.equal(stamp.label, "rig — not testnet");
const seller = kitSeller(19);
const { signature, ...scope } = kitListing(seller, { notBefore: Date.now() - 1000, publicEndpoint: "http://127.0.0.1:8787" });
function signed(fields: Record<string, unknown>) {
  const draft = { ...scope, ...fields };
  return { ...draft, signature: { algorithm: "ed25519", signer: seller.claim, value: seller.sign("dacs-listing:v1:", contentHash(draft)) } };
}
const listing = signed({ pinVersion: stamp.pinVersion, chainIdentity: stamp.chainIdentity });
assert.ok(await verifyListing(listing));
assert.ok(await verifyListing(signed({ profile: { pinVersion: stamp.pinVersion, chainIdentity: stamp.chainIdentity } })));
const explicitRig = { kind: "rig", network: "rig" };
assert.ok(await verifyListing(signed({ pinVersion: stamp.pinVersion, ...explicitRig, profile: explicitRig })));
const contradictions = [{ network: "demos-testnet" }, { network: "testnet" }, { kind: "testnet" }, { kind: "other" }]
  .flatMap(fields => [fields, { profile: fields }, { networkBinding: fields }]);
for (const fields of [{}, { pinVersion: "rig/" + "f".repeat(64) },
  ...contradictions.map(fields => ({ pinVersion: stamp.pinVersion, ...fields })),
  { pinVersion: stamp.pinVersion, chainIdentity: "f".repeat(64) },
  { pinVersion: stamp.pinVersion, profile: { pinVersion: "other" } }]) {
  const wrong = signed(fields);
  assert.equal(await verifyListing(wrong), null);
  assert.equal(await verifyStoredListing(wrong, "stor-" + "0".repeat(40)), null);
}

// Exercise CREATE-based admission with an actual SDK-verified profile
// and valid test signatures, including contradictions signed by the seller.
const rig = directoryRig()!;
const programName = "dacs1:listing:test";
const address = deriveStorageAddress(seller.owner, programName, 1, "");
const fields = ["dacs-demos-network-binding/v1", "demos-testnet", stamp.chainIdentity, stamp.pinVersion,
  rig.rpc + "/", "dacs-seller-tp1-node"];
const [bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority] = fields;
const networkBinding = { bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority,
  bindingId: sha256Hex(JSON.stringify(fields)) };
async function admit(extra: Record<string, unknown>, corruptSignature = false) {
  const data = signed(extra);
  if (corruptSignature) data.signature.value = seller.sign("dacs-listing:v1:", "0".repeat(64));
  const metadata = { artifactKind: "Listing", networkBinding, contentHash: contentHash(data),
    envelopeHash: sha256Hex(canonicalize(data)) };
  const write = { operation: "CREATE_STORAGE_PROGRAM", storageAddress: address, programName, salt: "", metadata, data };
  const proof = listingCreateProof(rig, address, { from: seller.owner, nonce: 1, data: ["storageProgram", write] });
  assert.ok(proof);
  return verifyAnchoredListingResult({ ...write, owner: seller.owner }, address, proof);
}
assert.ok((await admit({})).ok);
assert.deepEqual(await admit({}, true), { ok: false, code: "LISTING_SIGNATURE_INVALID" });
assert.ok((await admit({ pinVersion, profile: { chainIdentity } })).ok);
assert.ok((await admit({ ...explicitRig, profile: explicitRig })).ok);
// Anchored rig reads must carry a matching settled CREATE proof even when the
// Listing itself signs the rig pin and the node omits networkBinding metadata.
const signedPinAnchor = { owner: seller.owner, programName, storageAddress: address, data: listing };
assert.deepEqual(await verifyAnchoredListingResult(signedPinAnchor, address), { ok: false, code: "NORMATIVE_LISTING_INVALID" });
assert.deepEqual(await verifyAnchoredListingResult({ ...signedPinAnchor, metadata: {} }, address), { ok: false, code: "NORMATIVE_LISTING_INVALID" });
assert.equal(await verifyReferencedListing({ raw: listing, locator: address }), null);
assert.equal(await verifyReferencedListing({
  raw: listing,
  locator: address,
  rigAnchor: { owner: seller.owner, programName, storageAddress: address },
}), null);
const legacySignedScope = {
  agentId: seller.claim,
  serviceId: "legacy-rig-svc",
  name: "Legacy rig service",
  description: "Legacy listing carrying a signed rig pin",
  claimRequirements: [],
  supportedNegotiation: ["negotiate-fixed-price"],
  supportedPaymentRails: ["pay-dem"],
  supportedDelivery: ["deliver-attested-payload"],
  pinVersion,
  chainIdentity,
};
const legacySignedListing = {
  ...legacySignedScope,
  signature: { algorithm: "ed25519", signer: seller.claim, value: seller.sign("dacs-listing:v1:", legacyListingHash(legacySignedScope)) },
};
assert.deepEqual(
  await verifyAnchoredListingResult({ owner: seller.owner, programName, storageAddress: address, data: legacySignedListing }, address),
  { ok: false, code: "NORMATIVE_LISTING_INVALID" },
);
for (const fields of [
  ...contradictions,
  { profile: { pinVersion: "rig/" + "f".repeat(64) } }, { chainIdentity: "f".repeat(64) },
  { pinVersion, networkBinding: { chainIdentity: "f".repeat(64) } }, { padding: "x".repeat(16_384) },
  ...["http://127.0.0.1:8788", "http://127.0.0.1:8787/path", "http://user@127.0.0.1:8787"]
    .map(publicEndpoint => ({ seller: { ...scope.seller as object, publicEndpoint } })),
]) assert.equal((await admit(fields)).ok, false);

// Both signed copies of a completed deal must resolve the same admitted Listing.
// The proof is in the indexer's in-flight scan, not yet in the published store.
const deal = await vector("rig-completed");
const owner = "0x" + dids[1].slice(-64);
const locator = deriveStorageAddress(owner, programName, 1, "");
const metadata = { artifactKind: "Listing", networkBinding, contentHash: contentHash(deal.listing),
  envelopeHash: sha256Hex(canonicalize(deal.listing)) };
const write = { operation: "CREATE_STORAGE_PROGRAM", storageAddress: locator, programName, salt: "", metadata, data: deal.listing };
const proof = listingCreateProof(rig, locator, { from: owner, nonce: 1, data: ["storageProgram", write] });
assert.ok(proof);
const storage = mock.method(globalThis, "fetch", async (input: string) => {
  const at = input.split("/").pop()!;
  if (at === locator) return Response.json({ success: true, owner, ...write });
  return Response.json({ success: true, owner, data: maps.get(at) });
});
const registration = {
  primaryClaim: dids[1], displayName: "seller", listingAnchors: [locator],
  deals: [registeredDeal("rig-completed", deal.locators.buyer, deal.locators.seller)],
  bundleBindings: [
    await bindingFor("rig-completed", "buyer", deal.locators.buyer, deal.buyerBundle, 0),
    await bindingFor("rig-completed", "seller", deal.locators.seller, deal.sellerBundle, 1),
  ],
};
for (const admitted of [true, false]) {
  const indexed = await indexRegistration(registration, undefined, async () => ({}), undefined, undefined, undefined,
    fixtureCommitments, { ...loadScanState(), rigListingCreates: admitted ? { [locator]: proof } : {} });
  assert.equal(indexed.listings.length, Number(admitted));
  assert.equal(indexed.deals[0].refsVerified, admitted);
}
storage.mock.restore();

// A seller-signed rig pin with no CREATE proof and no networkBinding metadata
// must never be published by the indexer in rig mode.
const unprovedFetch = mock.method(globalThis, "fetch", async () =>
  Response.json({ success: true, owner: seller.owner, programName, storageAddress: address, data: listing }));
try {
  const unprovedIndexed = await indexRegistration(
    { primaryClaim: seller.claim, displayName: "unproved", listingAnchors: [address] },
    undefined, async () => ({}), undefined, undefined, undefined,
    fixtureCommitments, { ...loadScanState(), rigListingCreates: {} },
  );
  assert.equal(unprovedIndexed.listings.length, 0);
} finally {
  unprovedFetch.mock.restore();
}

// Use the completed CREATE-bound deal and the same verdict as the browser button.
// The test authority authenticates fixture receipts only. The deployed UI has no such adapter.
const { raw: nativeListing, rigAnchor } = listingEvidence({ ...write, owner }, locator, { [locator]: proof });
const registrationReply = { owners: { buyer: dids[0], seller: dids[1] },
  buyerBundleRef: deal.locators.buyer, sellerBundleRef: deal.locators.seller };
const browser = mock.method(globalThis, "fetch", async (input: string) => {
  const { pathname, searchParams } = new URL(input, "http://127.0.0.1");
  if (pathname === "/api/dacs/deal-owners") return Response.json(registrationReply);
  assert.equal(pathname, "/api/dacs/artifact");
  if (searchParams.has("listing")) {
    assert.equal(searchParams.get("contentHash"), (deal.agreement.listingRef as { contentHash: string }).contentHash);
    return Response.json({ ref: locator, value: nativeListing, rigAnchor, networkProfile: stamp });
  }
  return Response.json({ value: maps.get(searchParams.get("ref")!) });
});
process.env.DACS_BUILD_RIG_PIN = pinVersion;
process.env.DACS_BUILD_RIG_CHAIN = chainIdentity;
process.env.DACS_BUILD_RIG_SELLERS = rig.profile.sellerOrigins.join(",");
Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
try {
  const ref = deal.locators.buyer;
  const evidence = await verifyDealEvidence(ref, dids[0]);
  assert.equal(evidence.signaturesOk, true);
  assert.equal(evidence.refsOk, false);
  assert.equal(evidence.verification.ok, false);
  const partial = await verifyDeal(ref, dids[0], dids[1]);
  assert.equal(partial.verdict, "limited");
  assert.equal(partial.copyVerified, true);
  assert.equal(partial.commitment, "unverified");
  assert.match(partial.reason!, /commitment not verified here/i);
  assert.equal(partial.ok, false);
  assert.equal((await verifyDeal(ref, dids[0], dids[0])).verdict, "fail");
  maps.set(ref, { ...deal.buyerBundle, anchoredByRole: "seller" });
  assert.equal((await verifyDeal(ref, dids[0], dids[1])).verdict, "fail");
  maps.set(ref, deal.buyerBundle);
  registrationReply.buyerBundleRef = "";
  const unregistered = await verifyDeal(ref, dids[0], dids[1]);
  assert.equal(unregistered.verdict, "limited");
  assert.equal(unregistered.copyVerified, false);
  assert.equal(unregistered.commitment, "unverified");
  registrationReply.buyerBundleRef = ref;

  maps.set(deal.locators.agreement, { ...deal.agreement, generatedAt: 0 });
  await assert.rejects(verifyDeal(ref, dids[0], dids[1]), /agreement reference failed/);
  maps.set(deal.locators.agreement, deal.agreement);

  const signed = commitmentProof(deal.agreement, deal.agreement.listingRef as Record<string, unknown>);
  const verifier = { pinVersion, chainIdentity, verifyReceipt: fixtureCommitments.verifyReceipt, resolve: async () => signed };
  const verified = await verifyDeal(ref, dids[0], dids[1], verifier);
  assert.equal(verified.verdict, "strict-pass");
  assert.equal(verified.commitment, "verified");
  for (const change of [{ chainIdentity: "f".repeat(64) }, { pinVersion: "rig/other" }]) {
    await assert.rejects(verifyDeal(ref, dids[0], dids[1], { ...verifier, ...change }), /rig network/);
  }
  signed.record.createdAt = 2;
  await assert.rejects(verifyDeal(ref, dids[0], dids[1], verifier), /unauthenticated session orchestrator signature/);
  signed.record.createdAt = 1;
  signed.receipt.blockRef!.timestamp = 91;
  await assert.rejects(verifyDeal(ref, dids[0], dids[1], verifier), /receipt proof rejected/);
} finally {
  Reflect.deleteProperty(globalThis, "window");
  browser.mock.restore();
  delete process.env.DACS_BUILD_RIG_PIN;
  delete process.env.DACS_BUILD_RIG_CHAIN;
  delete process.env.DACS_BUILD_RIG_SELLERS;
}

// Exercise the separate strict policy layered on the legacy SDK's ref verdicts.
const agreement = { jobId: "rig-legacy", buyer: dids[0], seller: dids[1], listingRef: locator };
const agreementHash = legacyListingHash(agreement);
const agreementRef = { kind: "dacs-3-agreement", id: "agreement", contentHash: agreementHash } as const;
const legacy: BundleVerification = {
  ok: true, fullyVerified: true, signatures: [],
  bundle: {
    bundleVersion: "1", jobId: agreement.jobId, outcome: "completed", anchoredByRole: "buyer",
    listingRef: { listingId: "svc", version: 1, contentHash: metadata.contentHash }, agreementRef,
    parties: [{ role: "buyer", primaryClaim: dids[0], bundleHash: "a".repeat(64) },
      { role: "seller", primaryClaim: dids[1], bundleHash: "b".repeat(64) }],
    phaseSummary: [], vetRecords: [], settlementEvidence: [], recipeRegistryVersion: 1, railRegistryVersion: 1, finalisedAt: 120,
  },
  refs: [{ kind: agreementRef.kind, id: agreementRef.id, verdict: "ok" },
    { kind: "dacs-1-listing", id: "svc", verdict: "ok" }],
};
const signatures = [kitSeller(11), kitSeller(12)].map(party => ({
  algorithm: "ed25519", party: party.claim, value: party.sign("dacs-agreement:v1:", agreementHash),
}));
const strict = (creates: Record<string, string>) => refsPassStrictPolicy(legacy, [
  { kind: agreementRef.kind, raw: { ...agreement, signatures } },
  { kind: "dacs-1-listing", ...listingEvidence({ ...write, owner }, locator, creates) },
]);
assert.equal(await strict({ [locator]: proof }), true);
assert.equal(await strict({}), false);
assert.equal(await strict({ [locator]: "0".repeat(64) + "." + "0".repeat(64) }), false);

// A node that answers the chain checks but not its build report is unreadable, not on the wrong chain.
{
  const realFetch = globalThis.fetch;
  const asked = (init?: RequestInit) => JSON.parse(String(init?.body)).params[0].message;
  const refusal = async (buildReport: () => Promise<Response>) => {
    const node = mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
      asked(init) === "getNetworkInfo" ? buildReport() : realFetch(url, init));
    try { return await servedCatalogChain(); } finally { node.mock.restore(); }
  };
  for (const [buildReport, status, cause] of [
    [async () => { throw new TypeError("fetch failed"); }, 503, /^NODE_TRANSPORT: fetch failed$/],
    [async () => new Response("", { status: 502 }), 503, /^NODE_TRANSPORT: getNetworkInfo transport failed$/],
    [async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }, 503, /^NODE_TIMEOUT: /],
    [async () => Response.json({ result: 200, response: { chainId: 0 } }), 409, /^WRONG_CHAIN: .*rig deployment$/],
  ] as const) {
    const served = await refusal(buildReport);
    assert.ok(!served.ok);
    assert.equal(served.status, status);
    assert.match(served.cause, cause);
  }
  assert.ok((await servedCatalogChain()).ok);
}

const req = new NextRequest("http://127.0.0.1/api/dacs/listings");
const discovery = await manifest(req);
const doc = await discovery.clone().json();
assert.equal(doc.substrates.demos.network, "rig");
assert.equal(doc.substrates.demos.pinVersion, stamp.pinVersion);
assert.equal(doc.substrates.demos.rpcUrl, process.env.EXPECTED_RPC);
const refused = await artifact(req);
assert.equal(refused.status, 400);
for (const response of [discovery, await health(), await listings(req), refused]) {
  assert.equal(response.headers.get("x-dacs-profile-hash"), stamp.hash);
  assert.deepEqual((await response.json()).networkProfile, stamp);
}

const raw = catalogJson(req, listing, { rawDocument: true });
assert.deepEqual(await raw.json(), listing);
assert.equal(raw.headers.get("x-dacs-label"), "rig - not testnet");
req.headers.set("if-none-match", raw.headers.get("etag")!);
const cached = catalogJson(req, listing, { rawDocument: true });
assert.equal(cached.status, 304);
assert.equal(cached.headers.get("x-dacs-profile-hash"), stamp.hash);

// OpenAPI and Listing schema documents must be served verbatim in rig mode
// while retaining rig response headers on ordinary, conditional and redirect replies.
for (const [path, handler, expected] of [
  ["/openapi.json", openApi, openApiDocument(rig.origin)],
  ["/schemas/listing-summary.v2.schema.json", listingSchema, listingSummarySchema],
] as const) {
  const docReq = new NextRequest(rig.origin + path);
  const res = await handler(docReq);
  assert.equal(res.status, 200, path);
  assert.equal(res.headers.get("x-dacs-network"), "rig", path);
  assert.equal(res.headers.get("x-dacs-label"), "rig - not testnet", path);
  assert.equal(res.headers.get("x-dacs-profile-hash"), stamp.hash, path);
  assert.equal(res.headers.get("x-dacs-pin-version"), stamp.pinVersion, path);
  const parsed = await res.json();
  assert.equal("networkProfile" in parsed, false, path);
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(expected)), path);
  const conditional = await handler(new NextRequest(rig.origin + path, {
    headers: { "if-none-match": res.headers.get("etag")! },
  }));
  assert.equal(conditional.status, 304, path);
  assert.equal(conditional.headers.get("x-dacs-profile-hash"), stamp.hash, path);
}
const schemaRedirect = await listingSchemaRedirect();
assert.equal(schemaRedirect.status, 308);
assert.equal(schemaRedirect.headers.get("location"), "/schemas/listing-summary.v2.schema.json");
assert.equal(schemaRedirect.headers.get("x-dacs-profile-hash"), stamp.hash);

// Exercise all three wallet POSTs with a signed rail snapshot. Leave the
// deployment preflight on the same loopback node as the startup checks.
const build = createBuildListingPost(signedRailSnapshot);
const post = (publicEndpoint: string, extra = {}) => build(new NextRequest(rig.origin + "/api/dacs/build-listing", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    claim: seller.claim, serviceId: "rig-preview", name: "Rig preview", description: "Test listing",
    rails: ["ap2:stripe-paymentintents"], delivery: ["deliver-storage-program"],
    pricing: { kind: "fixed", amount: "1", currency: "USD" }, publicEndpoint, ...extra,
  }),
}));
const origin = "http://127.0.0.1:8787";
const challenge = await post(origin);
assert.equal(challenge.status, 200, await challenge.clone().text());
const { identityMessage, identityPresentedAt, listingVersion } = await challenge.json();
for (const other of [origin + "/", origin + "/path", " " + origin, "http://127.0.0.1:8788",
  "http://user@127.0.0.1:8787", "https://seller.example.org"]) {
  const response = await post(other);
  assert.equal(response.status, 400, other);
  assert.match((await response.json()).error, /sellerOrigins/);
}
const rpcFetch = globalThis.fetch;
mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
  assert.equal(url, rig.rpc + "/");
  const { message } = JSON.parse(String(init?.body)).params[0];
  if (message === "searchStoragePrograms") return Response.json({ result: 200, response: [] });
  if (message === "getAddressNonce") return Response.json({ result: 200, response: 0 });
  return rpcFetch(url, init);
});
const authenticated = {
  identityPresentedAt, listingVersion,
  identitySignature: Buffer.from(seller.sign("", identityMessage), "base64url").toString("hex"),
};
const preview = await post(origin, authenticated);
assert.equal(preview.status, 200, await preview.clone().text());
const { listing: draft, message } = await preview.json();
assert.equal(draft.seller.publicEndpoint, origin);
assert.equal(draft.pinVersion, stamp.pinVersion);
assert.equal(draft.chainIdentity, stamp.chainIdentity);
const prepared = await post(origin, {
  ...authenticated, listingSignature: Buffer.from(seller.sign("", message), "base64url").toString("hex"),
});
assert.equal(prepared.status, 200, await prepared.clone().text());
const publication = await prepared.json();
assert.ok(publication.tx);
assert.equal(publication.listing.seller.publicEndpoint, origin);
assert.ok(await verifyListing(publication.listing));
