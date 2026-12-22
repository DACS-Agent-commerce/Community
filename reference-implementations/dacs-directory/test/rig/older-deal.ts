import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { contentHash } from "@kynesyslabs/dacs/canonical";
import React, { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { sellerOrigins } from "./mock-profile.js";
import { rigFacts } from "../fixtures/rig-facts.js";

process.env.DACS_SCAN_FINALITY_DEPTH = "2";
/** What both readers answered the SDK's reads of the Listing with, in order. */
let handedOver: unknown[] = [];
// The SDK check itself is unchanged; mock it before the readers load so that they get this recording one.
const sdk = await import("../../vendor/dacs-sdk/dist/agent/verifyBundleCore.js");
const recordingCore: typeof sdk.verifyBundleCore = (bundleRef, deps) => sdk.verifyBundleCore(bundleRef, { ...deps,
  readArtifact: async (at) => {
    const raw = await deps.readArtifact(at);
    if (at !== bundleRef) handedOver.push(raw);
    return raw;
  } });
mock.module("../../vendor/dacs-sdk/dist/agent/verifyBundleCore.js", { namedExports: { ...sdk, verifyBundleCore: recordingCore } });
const { CreateHistory, historySeller } = await import("../fixtures/rig-create-history.js");
const { kitSeller, locator } = await import("../fixtures/kit-listing.js");
const { dids, maps, sign, vector } = await import("../fixtures/current-evidence.js");
const { fixtureCommitments } = await import("../fixtures/commitment-proof.js");
const { deriveStorageAddress } = await import("../../src/catalog/chain.js");
const { legacyListingHash } = await import("../../src/catalog/legacyListingHash.js");
const { legacySessionAnchorName } = await import("../../src/catalog/legacySessionAnchorName.js");
const { reindexAll } = await import("../../src/catalog/reindexCore.js");
const store = await import("../../src/catalog/store.js");
const { verifyDeal } = await import("../../src/components/verify-deal-evidence.js");
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
const { default: VerifyDeal } = await import("../../src/components/VerifyDeal.js");

type Obj = Record<string, unknown>;
const { pinVersion, chainIdentity } = rigFacts;
const [httpOrigin, httpsOrigin] = sellerOrigins;
const REASON = "This older deal format can't be checked for a Listing with a private http seller address.";
const REFERENCE_FAILURE = "one or more referenced artifact signatures are missing or invalid";
const LISTING = "dacs-1-listing";
const jobId = "older-job";
const signers = [kitSeller(11), historySeller, kitSeller(13)];
const [agreementAt, buyerCopyAt, sellerCopyAt] = [locator(2), locator(3), locator(4)];

process.env.DACS_BUILD_RIG_PIN = pinVersion;
process.env.DACS_BUILD_RIG_CHAIN = chainIdentity;
process.env.DACS_BUILD_RIG_SELLERS = sellerOrigins.join(",");

let history: InstanceType<typeof CreateHistory>;
mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), "http://127.0.0.1:8788");
  return url.pathname.startsWith("/api/dacs/") ? directoryReply(url) : history.fetch(input, init);
});

/** What the Directory's own routes answer the browser about the stored deal. */
function directoryReply({ pathname, searchParams }: URL): Response {
  if (pathname === "/api/dacs/deal-owners") {
    return Response.json({ owners: { buyer: dids[0], seller: dids[1] }, buyerBundleRef: buyerCopyAt, sellerBundleRef: sellerCopyAt });
  }
  const at = searchParams.get("ref") ?? agreementAt;
  const { owner, programName, data } = history.programs.get(at)!;
  if (searchParams.get("listing") !== "1") return Response.json({ value: data });
  const createProof = store.loadScanState().rigListingCreates?.[at];
  return Response.json({ ref: at, value: data, networkProfile: { pinVersion, chainIdentity },
    rigAnchor: { owner, programName, storageAddress: at, createProof } });
}

/** A signed current Listing whose seller names `publicEndpoint`. */
async function listingWith(publicEndpoint?: string, change: (scope: Obj) => void = () => {}): Promise<Obj> {
  const { signature: _signature, ...scope } = structuredClone((await vector(jobId)).listing) as Obj;
  if (publicEndpoint) (scope.seller as Obj).publicEndpoint = publicEndpoint;
  change(scope);
  return { ...scope, signature: await sign(scope, "listing", 1) };
}

/** Run `check` as the browser build does, with only its public rig pins. */
async function inBrowser<T>(check: () => Promise<T>): Promise<T> {
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  try { return await check(); } finally { Reflect.deleteProperty(globalThis, "window"); }
}

interface DealOptions {
  /** The agreement's Listing pin, made from the bundle's; the same pin by default, and none for undefined. */
  agreementPin?: (pin: Obj) => unknown;
  seller?: number; listingRef?: Obj; bundle?: Obj; tamper?: Obj;
}

/** Store an older-format deal for `listing`, signed by both parties, and read it with both readers. */
async function readDeal(listing: Obj, { agreementPin = (pin) => pin, seller = 1, listingRef, bundle, tamper }: DealOptions = {}) {
  history = new CreateHistory(deriveStorageAddress);
  handedOver = [];
  store.resetCatalogChain(chainIdentity, true, null);
  const { address } = history.create(listing);
  const pin = { listingId: "svc", version: 1, contentHash: contentHash(listing), ...listingRef };
  const signed = (scope: Obj, separator: string) => [0, seller].map((index) =>
    ({ party: dids[index], algorithm: "ed25519", value: signers[index].sign(separator, legacyListingHash(scope)) }));
  const agreementScope: Obj = {
    jobId, pattern: "fixed-price", buyer: dids[0], seller: dids[seller], listingRef: address,
    ...(agreementPin(pin) !== undefined && { dacsSdkListingPin: agreementPin(pin) }),
    price: { amount: "1", asset: "DEM", decimals: 18, rail: "pay-dem" },
    delivery: { phase: "deliver-attested-payload", format: "application/json" }, expiresAt: "2099-01-01T00:00:00.000Z",
  };
  const agreement = { ...agreementScope, signatures: signed(agreementScope, "dacs-agreement:v1:") };
  const scope: Obj = {
    bundleVersion: "1", jobId, outcome: "completed", listingRef: pin,
    agreementRef: { kind: "dacs-3-agreement", id: `agreement-${jobId}`, contentHash: legacyListingHash(agreementScope) },
    parties: [
      { role: "buyer", primaryClaim: dids[0], bundleHash: "a".repeat(64) },
      { role: "seller", primaryClaim: dids[seller], bundleHash: "b".repeat(64) },
    ],
    phaseSummary: [{ index: 0, kind: "commit-agreement", outcome: "ok" }], vetRecords: [], settlementEvidence: [],
    recipeRegistryVersion: 1, railRegistryVersion: 1, finalisedAt: 1_700_000_000_000, ...bundle,
  };
  const copy = { ...scope, signatures: signed(scope, "dacs-bundle:v1:"), ...tamper };
  history.program(agreementAt, signers[0].owner, legacySessionAnchorName.agreement(jobId), agreement);
  history.program(buyerCopyAt, signers[0].owner, "buyer-copy", { ...copy, anchoredByRole: "buyer" });
  history.program(sellerCopyAt, historySeller.owner, "seller-copy", { ...copy, anchoredByRole: "seller" });
  history.transfers(2);
  maps.set(agreementAt, agreement);
  const stored = structuredClone([...history.programs]);

  store.saveRegistrations([{ primaryClaim: dids[1], displayName: "Seller", listingAnchors: [address], deals: [{
    jobId, rail: "pay-dem", buyerBundleRef: buyerCopyAt, sellerBundleRef: sellerCopyAt, owners: { buyer: dids[0], seller: dids[1] },
  }] }]);
  const log: string[] = [];
  await reindexAll({ nodeDeployment: async () => ({ ok: true, build: "fixture", chainIdentity, warning: null }),
    log: (line) => { log.push(line.trim()); }, resolveIdentities: async () => ({}), commitment: fixtureCommitments });
  const [indexed] = store.loadCatalog().sellers.flatMap((record) => record.deals);

  const browser = await inBrowser(() => verifyDeal(buyerCopyAt, dids[0], dids[seller]));
  assert.deepEqual([...history.programs], stored, "no stored byte is changed");
  return { indexed, browser, refusals: log.filter((line) => line.startsWith("bundle refused")),
    refVerdicts: Object.fromEntries(browser.refs.map((ref) => [ref.kind, ref.verdict])) };
}

test("an older deal for a Listing with a private http seller address is refused with that reason", async () => {
  const { indexed, browser, refusals, refVerdicts } = await readDeal(await listingWith(httpOrigin));
  assert.equal(browser.reason, REASON);
  assert.equal(browser.verdict, "fail");
  assert.equal(browser.ok, false);
  assert.equal(browser.copyVerified, false);
  assert.equal(browser.commitment, undefined);
  assert.deepEqual(refVerdicts, { "dacs-3-agreement": "ok", [LISTING]: "unsupported" });
  assert.equal(indexed.signatureVerified, true);
  assert.equal(indexed.refsVerified, false);
  assert.equal(indexed.reputationEligible, false);
  assert.deepEqual(refusals, [
    `bundle refused: job "${jobId}" buyer copy at ${buyerCopyAt}: ${REASON}`,
    `bundle refused: job "${jobId}" seller copy at ${sellerCopyAt}: ${REASON}`,
  ]);
});

test("the Verify Deal panel shows that reason and never a verified deal", async () => {
  await readDeal(await listingWith(httpOrigin));
  let panel: ReactTestRenderer | undefined;
  act(() => { panel = create(React.createElement(VerifyDeal, { bundleRef: buyerCopyAt, buyerOwner: dids[0], expectedSeller: dids[1] })); });
  await inBrowser(async () => { await act(async () => { await panel!.root.findByType("button").props.onClick(); }); });
  const shown = JSON.stringify(panel!.toJSON());
  act(() => panel!.unmount());
  assert.ok(shown.includes(REASON));
  assert.ok(shown.includes("✗ Evidence failed verification"));
  assert.ok(shown.includes("— can't be checked in this older deal format"));
  assert.ok(!shown.includes("Evidence is strictly verified"));
});

test("neither reader hands the SDK a Listing with a private http seller address", async () => {
  await readDeal(await listingWith(httpOrigin));
  assert.deepEqual(handedOver, [null, null, null], "two copies in the index and one in the browser");
  const listing = await listingWith(httpsOrigin);
  await readDeal(listing);
  assert.deepEqual(handedOver, [listing, listing, listing]);
});

for (const [name, publicEndpoint] of [["no seller address", undefined], ["an https seller address", httpsOrigin]] as const) {
  test(`an older deal for a Listing with ${name} is still checked in full`, async () => {
    const { indexed, browser, refusals, refVerdicts } = await readDeal(await listingWith(publicEndpoint));
    assert.equal(browser.verdict, "limited");
    assert.match(browser.reason ?? "", /^Commitment not verified here/);
    assert.deepEqual(refVerdicts, { "dacs-3-agreement": "ok", [LISTING]: "ok" });
    assert.equal(indexed.refsVerified, true);
    assert.deepEqual(refusals, []);
  });
}

const evidenceRef = { kind: "dacs-4-evidence", id: "evidence-missing", contentHash: "e".repeat(64) };
const otherFailures: Array<[string, () => Promise<{ listing: Obj; options?: DealOptions; reason?: string; verdict?: string }>]> = [
  ["a malformed Listing", async () => ({ listing: await listingWith(httpOrigin, (scope) => { delete scope.pricing; }) })],
  ["a Listing with another hash than the deal's", async () =>
    ({ listing: await listingWith(httpOrigin), options: { listingRef: { contentHash: "c".repeat(64) } } })],
  ["a Listing with another version than the deal's", async () =>
    ({ listing: await listingWith(httpOrigin), options: { listingRef: { version: 2 } } })],
  ["a Listing whose signature is wrong", async () => {
    const listing = await listingWith(httpOrigin);
    return { listing: { ...listing, signature: { ...listing.signature as Obj, value: signers[1].sign("dacs-listing:v1:", "f".repeat(64)) } } };
  }],
  ["a Listing with an http address the profile does not approve", async () => ({ listing: await listingWith("http://127.0.0.1:9999") })],
  ["another seller's Listing", async () => ({ listing: await listingWith(httpOrigin), options: { seller: 2 },
    reason: "bundle parties do not match the expected buyer/seller" })],
  ["an agreement that does not pin a current Listing", async () =>
    ({ listing: await listingWith(httpOrigin), options: { agreementPin: () => undefined } })],
  ["a null Listing pin in the agreement", async () =>
    ({ listing: await listingWith(httpOrigin), options: { agreementPin: () => null } })],
  ["one more field in the agreement's Listing pin", async () =>
    ({ listing: await listingWith(httpOrigin), options: { agreementPin: (pin) => ({ ...pin, note: "extra" }) } })],
  ["a malformed hash in the agreement's Listing pin", async () =>
    ({ listing: await listingWith(httpOrigin), options: { agreementPin: (pin) => ({ ...pin, contentHash: "c" }) } })],
  ["another hash in the agreement's Listing pin than in the bundle's", async () =>
    ({ listing: await listingWith(httpOrigin), options: { agreementPin: (pin) => ({ ...pin, contentHash: "c".repeat(64) }) },
      verdict: "hash-mismatch" })],
  ["a changed bundle", async () => ({ listing: await listingWith(httpOrigin), options: { tamper: { outcome: "failed-perm" } },
    reason: "required buyer/seller signatures are missing or invalid", verdict: "unsupported" })],
  ["missing settlement evidence", async () => ({ listing: await listingWith(httpOrigin),
    options: { bundle: { settlementEvidence: [evidenceRef] } }, verdict: "unsupported" })],
];
for (const [name, arrange] of otherFailures) {
  test(`an older deal with ${name} keeps its own reason`, async () => {
    const { listing, options, reason = REFERENCE_FAILURE, verdict = "invalid-shape" } = await arrange();
    const { indexed, browser, refusals, refVerdicts } = await readDeal(listing, options);
    assert.equal(browser.reason, reason);
    assert.equal(browser.verdict, "fail");
    assert.equal(refVerdicts[LISTING], verdict);
    assert.equal(indexed.refsVerified, false);
    assert.deepEqual(refusals, []);
  });
}

test("an older deal for a Listing without its checked CREATE keeps its own reason", async () => {
  const listing = await listingWith(httpOrigin);
  const { confirmedBlock } = CreateHistory.prototype;
  mock.method(CreateHistory.prototype, "confirmedBlock", function (this: InstanceType<typeof CreateHistory>, id: number) {
    return confirmedBlock.call(this, id, { content: { timestamp: 1, ordered_transactions: [] } });
  });
  const { indexed, browser, refusals, refVerdicts } = await readDeal(listing);
  assert.equal(browser.reason, REFERENCE_FAILURE);
  assert.equal(refVerdicts[LISTING], "invalid-shape");
  assert.equal(indexed.refsVerified, false);
  assert.deepEqual(refusals, []);
});
