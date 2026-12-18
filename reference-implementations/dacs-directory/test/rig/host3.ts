import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { mock } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";

// Verbatim request.content.exactCreate from the approved host3 CREATE.
// The private operator profile was not exported. Supply its public facts at
// the SDK loader boundary. smoke.test.mjs separately exercises real profiles.
const bytes = readFileSync(new URL("../fixtures/host3-listing-create.json", import.meta.url), "utf8").trimEnd();
const create = JSON.parse(bytes);
const { data, metadata, storageAddress: address } = create;
const pinVersion = "rig/7b813383018f73ac36675f8c9e00c25f4caa35bf00762f70a4a423cc1530e3e3";
const chainIdentity = "7b72d682e09cc3c55702d82f4613ac6b4bbdefadaf7f9c0acb2faa75f140371e";
const seller = data.signature.signer;
const owner = "0x" + seller.slice(-64);
const rpc = "http://127.0.0.1:64202";
const sellerOrigins = ["http://127.0.0.1:8787"];
const profile = {
  hash: pinVersion.slice(4), record: { pinVersion, chainIdentity },
  sellerOrigins, rpcOrigins: [rpc], directoryOrigins: ["http://127.0.0.1:8788"],
  deployment: { payload: { endpoint: rpc + "/" } },
};
process.env.DACS_DIRECTORY_RIG_PROFILE_SHA256 = pinVersion.slice(4);
const { loadPinnedRigProfile, rigDirectoryOrigin } = await import("../../src/catalog/rigSdk.mjs");
mock.module("../../src/catalog/rigSdk.mjs", {
  namedExports: { loadPinnedRigProfile, rigDirectoryOrigin, rigSdk: () => ({ loadRigProfile: () => profile, privateRpcOrigin: () => true }) },
});
mock.method(Date, "now", () => data.seller.identity.presentedAt + 60_000);
process.env.DACS_SCAN_FINALITY_DEPTH = "0";
const { scanChain } = await import("../../src/catalog/scan.js");
const { loadScanState, saveScanState, saveCatalog } = await import("../../src/catalog/store.js");
const { indexRegistration } = await import("../../src/catalog/indexer.js");
const { verifyIndexedListing, listingEvidence } = await import("../../src/catalog/indexedListing.js");
const { buildCurrentEvidenceGraph } = await import("../../src/catalog/evidenceGraph.js");
const { verifyReferencedArtifactSignature } = await import("../../src/catalog/bundlePolicy.js");
const { dids, locator, sign } = await import("../fixtures/current-evidence.js");
const { verifyListing, verifyStoredListing, verifyAnchoredListingResult } = await import("../../src/catalog/listingVerification.js");

assert.equal(canonicalize(create), bytes);
assert.equal(Buffer.byteLength(canonicalize(data)), 1858);
assert.equal(sha256Hex(canonicalize(data)), "78f4ffa20f5c745c74a3ea3efeb5209be928bdb36d69138c42d28875d35f097b");
const native = { success: true, owner, programName: create.programName, storageAddress: address, metadata, data };
const envelope = { from: owner, nonce: 1, type: "storageProgram", to: address, data: ["storageProgram", create] };
const tx = { id: 1, status: "confirmed", blockNumber: 23, hash: "1".repeat(64), type: "storageProgram", to: address };
let transaction = envelope;
mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
  if (url === rpc + "/storage-program/" + address) return Response.json(native);
  assert.equal(url, rpc + "/");
  const [call] = JSON.parse(String(init?.body)).params;
  assert.equal(call.message, "getTransactions");
  return Response.json({ result: 200, response: [{ ...tx, content: JSON.stringify(transaction) }] });
});
const scan = await scanChain(null);
assert.equal(scan.listings.get(address), owner);
const proof = scan.rigListingCreates?.[address];
assert.ok(proof);
saveScanState({ ...loadScanState(), rigListingCreates: scan.rigListingCreates });
const result = await indexRegistration({ primaryClaim: seller, displayName: "QA rig seller", listingAnchors: [address] },
  undefined, async () => ({}));
assert.equal(result.listings.length, 1);
const [summary] = result.listings;
assert.equal(summary.listingId, "qa-fixed-text-rig-20261218d");
assert.equal(summary.version, 1);
assert.equal(summary.contentHash, metadata.contentHash);
assert.equal(summary.publicEndpoint, sellerOrigins[0]);
assert.equal(summary.status, "active");
const { refreshReachabilityHints, probeReachabilitySurface } = await import("../../src/catalog/reachability.js");
const targets: string[] = [];
const candidates = [sellerOrigins[0], sellerOrigins[0] + "/", sellerOrigins[0] + "/other",
  "http://127.0.0.1:8786", "https://127.0.0.1:8787", "http://user@127.0.0.1:8787", "https://example.com"];
const listings = candidates.map(publicEndpoint => ({ ...summary, publicEndpoint }));
await refreshReachabilityHints([{ ...result, listings }], [], {
  probe: async surface => {
    targets.push(surface);
    return { status: "reachable", surface, checkedAt: Date.now() };
  },
});
assert.deepEqual(targets, sellerOrigins);
assert.equal(listings[0].reachabilityHint?.status, "reachable");
assert.ok(listings.slice(1).every(l => l.reachabilityHint === undefined));

// Give the fixture profile a fresh loopback port. A redirect proves the first
// hop answered, but must never trigger a second request, even on the same host.
const calls: string[] = [];
const server = createServer((req, res) => {
  calls.push(req.method + " " + req.url);
  if (calls.length > 1) {
    res.writeHead(200, { "x-oversized": "x".repeat(20_000) }).end();
    return;
  }
  res.writeHead(302, { location: "/other" }).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const local = server.address();
assert.ok(local && typeof local !== "string");
const origin = "http://127.0.0.1:" + local.port;
sellerOrigins.push(origin);
try {
  const active = { ...summary, publicEndpoint: origin };
  await refreshReachabilityHints([{ ...result, listings: [active, { ...active }] }], []);
  assert.deepEqual(active.reachabilityHint, { status: "reachable", checkedAt: Date.now(), surface: origin });
  assert.equal((await probeReachabilitySurface(origin + "/other")).status, "unknown");
  assert.deepEqual(calls, ["HEAD /"]);
  assert.equal((await probeReachabilitySurface(origin)).status, "unreachable");
  assert.deepEqual(calls, ["HEAD /", "HEAD /"]);
} finally {
  sellerOrigins.pop();
  server.close();
}

assert.deepEqual((await verifyIndexedListing(native, address))?.listing, data);
assert.equal(await verifyListing(data), null);
assert.equal(await verifyStoredListing(data, address), null);
assert.equal((await verifyAnchoredListingResult(native, address)).ok, false);

// A buyer can sign a pre-commit abort without the host3 seller's private key.
// Exercise the real signed graph, including its exact Listing tuple and validity.
const bundleRef = locator(123);
const scope = {
  bundleVersion: "1", jobId: "host3-abort", outcome: "aborted-by-self",
  listingRef: { listingId: summary.listingId, version: summary.version, contentHash: summary.contentHash },
  parties: [
    { role: "buyer", primaryClaim: dids[0], bundleHash: "a".repeat(64) },
    { role: "seller", primaryClaim: seller, bundleHash: "b".repeat(64) },
  ],
  phaseSummary: [], vetRecords: [], settlementEvidence: [],
  recipeRegistryVersion: 1, railRegistryVersion: 1, finalisedAt: Date.now(),
};
const bundle = { ...scope, signatures: [await sign(scope, "bundle", 0, true)], anchoredByRole: "buyer" };
const admitted = listingEvidence(native, address, scan.rigListingCreates);
const graphFor = (listing: typeof admitted) => buildCurrentEvidenceGraph(bundleRef, {
  read: async at => at === bundleRef ? bundle : null,
  resolveListing: async () => listing,
});
const graph = await graphFor(admitted);
assert.equal(graph.signaturesVerified, true, graph.reason);
assert.equal(graph.refsVerified, true, graph.reason);
assert.deepEqual(graph.listing, data);
const checkReference = (listing: typeof admitted) =>
  verifyReferencedArtifactSignature({ kind: "dacs-1-listing", ...listing });
assert.ok(await checkReference(admitted));
for (const refused of [
  { raw: data, locator: address },
  listingEvidence(native, address, undefined),
  { ...admitted, locator: locator(124) },
  { ...admitted, raw: { ...data, listingVersion: 2 } },
  { ...admitted, rigAnchor: { ...admitted.rigAnchor, createProof: proof.split(".")[0] } },
  { ...admitted, rigAnchor: { ...admitted.rigAnchor, owner: "0x" + "0".repeat(64) } },
  { ...admitted, rigAnchor: { ...admitted.rigAnchor, metadata: { ...metadata, networkBinding: {} } } },
]) {
  assert.equal((await graphFor(refused)).reason, "listing reference failed");
  assert.equal(await checkReference(refused), false);
}

for (const change of [
  { owner: "0x" + "0".repeat(64) }, { storageAddress: "stor-" + "0".repeat(40) }, { programName: "other" },
  { metadata: { ...metadata, networkBinding: {} } }, { data: { ...data, listingVersion: 2 } },
]) {
  assert.equal(await verifyIndexedListing({ ...native, ...change }, address), null);
}
// Exercise the real proxy contract, then use just the public browser build
// pins for verification. A successful response is not a trusted verdict.
const { NextRequest } = await import("next/server");
const { GET } = await import("../../app/api/dacs/artifact/route.js");
const { verifyDealEvidence } = await import("../../src/components/verify-deal-evidence.js");
const { fetchDealListing } = await import("../../src/components/verify-deal-requests.js");
saveCatalog({ catalogVersion: "1", generatedAt: Date.now(), sellers: [result] });
const request = (params: string) => GET(new NextRequest(`http://127.0.0.1:8788/api/dacs/artifact?${params}`));
const tuple = new URLSearchParams({ listing: "1", seller, listingId: summary.listingId,
  version: String(summary.version), contentHash: summary.contentHash });
const reply = await (await request(tuple.toString())).json();
assert.equal(reply.rigAnchor.createProof, proof);
assert.deepEqual(reply.value, data);
assert.deepEqual(await (await request("listing=1&ref=" + address)).json(), reply);
saveScanState({ ...loadScanState(), rigListingCreates: {} });
assert.equal((await request(tuple.toString())).status, 502);
saveScanState({ ...loadScanState(), rigListingCreates: scan.rigListingCreates });

process.env.DACS_BUILD_RIG_PIN = pinVersion;
process.env.DACS_BUILD_RIG_CHAIN = chainIdentity;
process.env.DACS_BUILD_RIG_SELLERS = sellerOrigins.join(",");
const nodeFetch = globalThis.fetch;
let browserReply = reply;
globalThis.fetch = async input => {
  const query = new URL(String(input), "http://127.0.0.1:8788").searchParams;
  if (query.get("ref") === bundleRef) return Response.json({ value: bundle });
  if (query.get("ref") !== address) assert.equal(query.toString(), tuple.toString());
  return Response.json(browserReply);
};
Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
try {
  const browser = await verifyDealEvidence(bundleRef, dids[0]);
  assert.ok(browser.verification.ok && browser.signaturesOk && browser.refsOk);
  assert.ok(await checkReference((await fetchDealListing({ ref: address }))!));
  for (const change of [
    { rigAnchor: undefined }, { rigAnchor: { ...reply.rigAnchor, createProof: undefined } },
    { rigAnchor: { ...reply.rigAnchor, programName: "other" } },
    { value: { ...data, listingVersion: 2 } }, { ref: locator(124) },
    { networkProfile: { ...reply.networkProfile, pinVersion: "rig/other" } },
  ]) {
    browserReply = { ...reply, ...change };
    await assert.rejects(verifyDealEvidence(bundleRef, dids[0]), /listing reference failed/);
  }
} finally {
  Reflect.deleteProperty(globalThis, "window");
  globalThis.fetch = nodeFetch;
}

sellerOrigins[0] += "/other";
assert.equal(await verifyIndexedListing(native, address), null);
sellerOrigins[0] = data.seller.publicEndpoint;

for (const change of [
  { network: "rig" },
  { pinVersion: "rig/" + "f".repeat(64) }, { chainIdentity: "f".repeat(64) },
  { endpoint: "http://127.0.0.1:64203/" }, { transportAuthority: "other" }, { bindingId: "0".repeat(64) },
]) {
  const networkBinding = { ...metadata.networkBinding, ...change };
  if (!("bindingId" in change)) {
    const { bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority } = networkBinding;
    networkBinding.bindingId = sha256Hex(JSON.stringify([bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority]));
  }
  const altered = { ...create, metadata: { ...metadata, networkBinding } };
  transaction = { ...envelope, data: ["storageProgram", altered] };
  assert.equal((await scanChain(null)).rigListingCreates?.[address], undefined);
}
for (const altered of [{ ...create, operation: "WRITE_STORAGE" }, { ...create, metadata: {} }]) {
  transaction = { ...envelope, data: ["storageProgram", altered] };
  assert.equal((await scanChain(null)).rigListingCreates?.[address], undefined);
}
