import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { mock } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";

// Verbatim request.content.exactCreate from the approved rig CREATE.
// The private operator profile was not exported. Supply its public facts at
// the SDK loader boundary. smoke.test.mjs separately exercises real profiles.
const bytes = readFileSync(new URL("../fixtures/rig-listing-create.json", import.meta.url), "utf8").trimEnd();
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
const { scanChain, MAX_RIG_CREATE_BLOCK_READS } = await import("../../src/catalog/scan.js");
const { loadCatalog, loadScanState, saveScanState, saveCatalog } = await import("../../src/catalog/store.js");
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
const confirmedBlock = (
  number: number,
  orderedTransactions: string[],
  overrides: Record<string, unknown> = {},
) => ({
  status: "confirmed",
  number,
  hash: "2".repeat(64),
  content: {
    timestamp: Math.floor(data.seller.identity.presentedAt / 1_000),
    ordered_transactions: orderedTransactions,
  },
  validation_data: { signatures: { [`0x${"aa".repeat(32)}`]: `0x${"bb".repeat(64)}` } },
  ...overrides,
});
let transaction: Record<string, unknown> = envelope;
let historyResponse: () => unknown[] = () => [{ ...tx, content: JSON.stringify(transaction) }];
let blockResponse: (blockNumber: number) => Response | Promise<Response> = (blockNumber) =>
  Response.json({ result: 200, response: blockNumber === tx.blockNumber ? confirmedBlock(blockNumber, [tx.hash]) : null });
let blockCalls = 0;
mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
  if (url === rpc + "/storage-program/" + address) return Response.json(native);
  assert.equal(url, rpc + "/");
  const [call] = JSON.parse(String(init?.body)).params;
  if (call.message === "getTransactions") {
    const start = call.data?.start;
    const rows = historyResponse();
    const page = start === "latest"
      ? rows
      : rows.filter((row) => typeof (row as { id?: unknown })?.id === "number" && Number((row as { id: number }).id) <= Number(start));
    const limit = typeof call.data?.limit === "number" ? call.data.limit : 100;
    return Response.json({ result: 200, response: page.slice(0, limit) });
  }
  assert.equal(call.message, "getBlockByNumber");
  blockCalls++;
  return blockResponse(Number(call.data?.blockNumber));
});
const scan = await scanChain(null);
assert.equal(scan.complete, true);
assert.equal(blockCalls, 1);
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

// A buyer can sign a pre-commit abort without the rig seller's private key.
// Exercise the real signed graph, including its exact Listing tuple and validity.
const bundleRef = locator(123);
const scope = {
  bundleVersion: "1", jobId: "rig-abort", outcome: "aborted-by-self",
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
const { fetchDealListing, VERIFY_DEAL_TIMEOUT_MESSAGE } = await import("../../src/components/verify-deal-requests.js");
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
    await assert.rejects(verifyDealEvidence(bundleRef, dids[0]), { message: "listing reference failed" });
  }

  // Each refusal comes from the real route, and the verification names it.
  let nodeAnswer = () => Response.json(native);
  globalThis.fetch = async input => {
    const url = String(input);
    if (url === rpc + "/storage-program/" + address) return nodeAnswer();
    const params = new URL(url, "http://127.0.0.1:8788").searchParams;
    return params.get("ref") === bundleRef ? Response.json({ value: bundle }) : request(params.toString());
  };
  const catalog = loadCatalog();
  assert.ok((await verifyDealEvidence(bundleRef, dids[0])).verification.ok);
  for (const [reason, refuse] of [
    ["unknown Listing tuple", () => saveCatalog({ ...catalog, sellers: [] })],
    ["Listing anchor failed verification", () => saveScanState({ ...loadScanState(), rigListingCreates: {} })],
    ["the node could not be read; the artifact is indeterminate", () => { nodeAnswer = () => new Response("", { status: 502 }); }],
    ["the node has no record at the Listing's address", () => {
      nodeAnswer = () => Response.json({ success: false, errorCode: "NOT_FOUND" }, { status: 404 });
    }],
    ["the record at the Listing's address is not a Listing", () => { nodeAnswer = () => Response.json({ ...native, data: null }); }],
  ] as const) {
    refuse();
    await assert.rejects(verifyDealEvidence(bundleRef, dids[0]), { message: `listing reference failed: ${reason}` });
    assert.equal(await fetchDealListing({ ref: address }) === null, reason !== "unknown Listing tuple",
      "a Listing asked for by address keeps its plain refusal");
    saveCatalog(catalog);
    saveScanState({ ...loadScanState(), rigListingCreates: scan.rigListingCreates });
    nodeAnswer = () => Response.json(native);
  }
  await assert.rejects(fetchDealListing({ seller: "", listingId: "x", version: "1", contentHash: "x" }),
    { message: "missing Listing tuple" });

  // A request that never gets an answer is named too, and so is a list from another network.
  for (const [reason, answer] of [
    [VERIFY_DEAL_TIMEOUT_MESSAGE, async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
    ["The network has changed.", async () => Response.json({ listMessage: "The network has changed." }, { status: 409 })],
  ] as const) {
    globalThis.fetch = async input => String(input).endsWith(bundleRef) ? Response.json({ value: bundle }) : answer();
    await assert.rejects(verifyDealEvidence(bundleRef, dids[0]), { message: `listing reference failed: ${reason}` });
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
  blockCalls = 0;
  assert.equal((await scanChain(null)).rigListingCreates?.[address], undefined);
  assert.equal(blockCalls, 0, "rows that do not yield a CREATE proof must not fetch blocks");
}
for (const altered of [{ ...create, operation: "WRITE_STORAGE" }, { ...create, metadata: {} }]) {
  transaction = { ...envelope, data: ["storageProgram", altered] };
  blockCalls = 0;
  assert.equal((await scanChain(null)).rigListingCreates?.[address], undefined);
  assert.equal(blockCalls, 0, "non-CREATE or unbound storage writes must not fetch blocks");
}

// A history row marked confirmed whose block omits the CREATE records no proof,
// even with two later transactions meeting the default settlement depth, and the
// matching native Listing is refused.
transaction = envelope;
const transferRow = (id: number) => ({
  id,
  status: "confirmed",
  type: "transfer",
  hash: id.toString(16).padStart(64, "9"),
  blockNumber: 24,
  to: owner,
  content: "{}",
});
process.env.DACS_SCAN_FINALITY_DEPTH = "2";
historyResponse = () => [transferRow(3), transferRow(2), { ...tx, content: JSON.stringify(envelope) }];
for (const orderedTransactions of [[], ["9".repeat(64)]]) {
  blockResponse = (blockNumber) => Response.json({ result: 200, response: confirmedBlock(blockNumber, orderedTransactions) });
  blockCalls = 0;
  const omitted = await scanChain(null);
  assert.equal(omitted.complete, true);
  assert.equal(blockCalls, 1);
  assert.equal(omitted.rigListingCreates?.[address], undefined, "block omitting CREATE must record no proof");
  saveScanState({ ...loadScanState(), rigListingCreates: omitted.rigListingCreates });
  const refused = await indexRegistration({ primaryClaim: seller, displayName: "QA rig seller", listingAnchors: [address] },
    undefined, async () => ({}));
  assert.equal(refused.listings.length, 0, "native Listing must be refused when claimed block omits CREATE");
}

// Malformed or missing hash/blockNumber records no proof and fetches no block.
process.env.DACS_SCAN_FINALITY_DEPTH = "0";
blockResponse = (blockNumber) => Response.json({ result: 200, response: confirmedBlock(blockNumber, [tx.hash]) });
for (const badRow of [
  { hash: undefined }, { hash: "" }, { hash: "not-a-hash" }, { hash: `0x${tx.hash}` },
  { blockNumber: undefined }, { blockNumber: null }, { blockNumber: -1 }, { blockNumber: 1.5 }, { blockNumber: "23" },
]) {
  historyResponse = () => [{ ...tx, ...badRow, content: JSON.stringify(envelope) }];
  blockCalls = 0;
  const malformed = await scanChain(null);
  assert.equal(malformed.complete, true);
  assert.equal(blockCalls, 0);
  assert.equal(malformed.rigListingCreates?.[address], undefined);
  saveScanState({ ...loadScanState(), rigListingCreates: malformed.rigListingCreates });
  const refused = await indexRegistration({ primaryClaim: seller, displayName: "QA rig seller", listingAnchors: [address] },
    undefined, async () => ({}));
  assert.equal(refused.listings.length, 0);
}

// Unconfirmed, wrong-number, malformed or bad-validator-signature blocks record no proof.
historyResponse = () => [{ ...tx, content: JSON.stringify(envelope) }];
for (const badBlock of [
  confirmedBlock(23, [tx.hash], { status: "pending" }),
  confirmedBlock(24, [tx.hash]),
  confirmedBlock(23, [tx.hash], { hash: "bad" }),
  confirmedBlock(23, [tx.hash], { content: { timestamp: -1, ordered_transactions: [tx.hash] } }),
  confirmedBlock(23, [tx.hash], { validation_data: undefined }),
  confirmedBlock(23, [tx.hash], { validation_data: { signatures: {} } }),
  confirmedBlock(23, [tx.hash], { validation_data: { signatures: { [`0x${"aa".repeat(32)}`]: "0x1234" } } }),
]) {
  blockResponse = () => Response.json({ result: 200, response: badBlock });
  const rejected = await scanChain(null);
  assert.equal(rejected.complete, true);
  assert.equal(rejected.rigListingCreates?.[address], undefined);
  saveScanState({ ...loadScanState(), rigListingCreates: rejected.rigListingCreates });
  const refused = await indexRegistration({ primaryClaim: seller, displayName: "QA rig seller", listingAnchors: [address] },
    undefined, async () => ({}));
  assert.equal(refused.listings.length, 0);
}

// An unreadable block records no proof, refuses admission, and does not advance
// the cursor past the CREATE, so a later scan and reindex admit it once readable.
const { reindexAll } = await import("../../src/catalog/reindexCore.js");
const { saveRegistrations } = await import("../../src/catalog/store.js");
const createAt4 = { ...tx, id: 4, content: JSON.stringify(envelope) };
historyResponse = () => [transferRow(6), transferRow(5), createAt4, transferRow(3), transferRow(2), transferRow(1)];
process.env.DACS_SCAN_FINALITY_DEPTH = "2";
const unreadResponses: Array<[string, () => Response | Promise<Response>]> = [
  ["HTTP 503", () => new Response("unavailable", { status: 503 })],
  ["RPC 500", () => Response.json({ result: 500, response: null })],
  ["null block", () => Response.json({ result: 200, response: null })],
  ["network error", () => Promise.reject(new Error("block transport timeout"))],
];
const rigDeployment = async () => ({ ok: true as const, build: "fixture", chainIdentity, warning: null });
for (const [label, respond] of unreadResponses) {
  blockResponse = respond;
  const failedScan = await scanChain(null, { sinceTxId: 0 });
  assert.equal(failedScan.complete, false, label);
  assert.ok(failedScan.scanError, label);
  assert.equal(failedScan.rigListingCreates?.[address], undefined, label);
  assert.ok(failedScan.highestTxId < createAt4.id, `${label}: cursor must not reach or pass unread CREATE`);

  saveRegistrations([{ primaryClaim: seller, displayName: "QA rig seller", listingAnchors: [address] }]);
  saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [] });
  saveScanState({
    schemaVersion: 10, lastSeenTxId: 0, listings: {}, rigListingCreates: {}, deals: {}, programs: {},
    revocations: {}, verifiedRevocations: {}, bundleBindings: {}, bundleBindingOverflow: [], anchorBackfillComplete: true,
  });
  await assert.rejects(
    reindexAll({ nodeDeployment: rigDeployment, log: () => {}, resolveIdentities: async () => ({}) }),
    /block|unavailable|timeout|not returned|500|503/i,
    label,
  );
  assert.equal(loadScanState().lastSeenTxId, 0, `${label}: reindex cursor must not move past unread CREATE`);
  assert.equal(loadScanState().rigListingCreates?.[address], undefined, `${label}: no proof saved`);
  assert.equal(loadCatalog().sellers.length, 0, `${label}: Listing must stay refused`);

  // Once the block becomes readable, both a resumed scan and a later reindex admit it.
  blockResponse = (blockNumber) => Response.json({ result: 200, response: confirmedBlock(blockNumber, [tx.hash]) });
  const recoveredScan = await scanChain(null, { sinceTxId: failedScan.highestTxId });
  assert.equal(recoveredScan.complete, true, label);
  assert.equal(recoveredScan.rigListingCreates?.[address], proof, label);
  assert.equal(recoveredScan.highestTxId, 4, label);

  await reindexAll({ nodeDeployment: rigDeployment, log: () => {}, resolveIdentities: async () => ({}) });
  assert.equal(loadScanState().lastSeenTxId, 4, `${label}: reindex advances once block is confirmed`);
  assert.equal(loadScanState().rigListingCreates?.[address], proof, label);
  const admittedSeller = loadCatalog().sellers.find((item) => item.primaryClaim === seller);
  assert.equal(admittedSeller?.listings.length, 1, `${label}: Listing admitted after recovery`);
  assert.equal(admittedSeller?.listings[0].listingId, "qa-fixed-text-rig-20261218d", label);
}

// Same-block CREATE rows share one block read, and distinct block reads are bounded per pass.
process.env.DACS_SCAN_FINALITY_DEPTH = "0";
const secondHash = "3".repeat(64);
historyResponse = () => [
  { ...tx, id: 2, hash: secondHash, content: JSON.stringify(envelope) },
  { ...tx, id: 1, content: JSON.stringify(envelope) },
];
blockResponse = (blockNumber) => Response.json({ result: 200, response: confirmedBlock(blockNumber, [tx.hash, secondHash]) });
blockCalls = 0;
const deduped = await scanChain(null);
assert.equal(deduped.complete, true);
assert.equal(deduped.rigListingCreates?.[address], proof);
assert.equal(blockCalls, 1, "multiple CREATE rows in one block must share one block read");

// Distinct rig CREATE block reads are bounded per scan pass without skipping unchecked rows.
const totalCreates = MAX_RIG_CREATE_BLOCK_READS + 5;
const hashFor = (id: number) => id.toString(16).padStart(64, "c");
const blockFor = (id: number) => 100 + id;
const cappedRows = Array.from({ length: totalCreates }, (_, index) => {
  const id = totalCreates - index;
  return { ...tx, id, hash: hashFor(id), blockNumber: blockFor(id), content: JSON.stringify(envelope) };
});
historyResponse = () => cappedRows;
blockResponse = (blockNumber) => {
  const id = blockNumber - 100;
  return Response.json({ result: 200, response: confirmedBlock(blockNumber, [hashFor(id)]) });
};
blockCalls = 0;
const capped = await scanChain(null, { sinceTxId: 0 });
assert.equal(blockCalls, MAX_RIG_CREATE_BLOCK_READS, "distinct block reads must stop at the per-pass cap");
assert.equal(capped.complete, false);
assert.match(capped.scanError ?? "", /exceeded \d+ block reads/);
assert.equal(capped.highestTxId, MAX_RIG_CREATE_BLOCK_READS, "cursor must stop before the first unchecked CREATE");

blockCalls = 0;
const remainder = await scanChain(null, { sinceTxId: capped.highestTxId });
assert.equal(blockCalls, 5, "follow-up scan verifies only the remaining unchecked CREATE blocks");
assert.equal(remainder.complete, true);
assert.equal(remainder.highestTxId, totalCreates);
assert.equal(remainder.rigListingCreates?.[address], proof);
