import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { catalogNodeDeployment } from "../src/catalog/listingFinality.js";
import type { SellerRecord } from "../src/catalog/types.js";
import { nodeOnChain, nodeServingInTurn, onPinnedChain, pinnedNodeAnswer, quietNodeAnswer, transactionHash } from "./fixtures/pinned-node.js";

const dataDirectory = mkdtempSync(join(tmpdir(), "dacs-directory-chain-reset-"));
const originalFetch = globalThis.fetch;
const transactions = (...ids: number[]) => ids.map((id) => ({ id, blockNumber: id, hash: transactionHash(id) }));
/** Serve a history, newest first; only its pages and blocks are expected once the deployment is injected. */
const serveTransactions = (...ids: number[]) => {
  globalThis.fetch = async (_input, init) => {
    const message = JSON.parse(String(init?.body)).params?.[0]?.message;
    assert.ok(message === "getTransactions" || message === "getBlockByNumber", message);
    return quietNodeAnswer(init?.body, transactions(...ids));
  };
};
const serveFiveTransactions = () => serveTransactions(5, 4, 3, 2, 1);
serveFiveTransactions();

process.env.DACS_DIRECTORY_DATA = dataDirectory;
process.env.DEMOS_RPC = "https://rpc.example";
process.env.DACS_SCAN_RESET_THRESHOLD = "1000";

const store = await import("../src/catalog/store.js");
const { seedScanState, readyChain } = await import("./fixtures/chain-state.js");
const { reindexAll } = await import("../src/catalog/reindexCore.js");
const { SCAN_STATE_SCHEMA_VERSION } = await import("../src/catalog/scanState.js");

test.after(() => {
  globalThis.fetch = originalFetch;
  rmSync(dataDirectory, { recursive: true, force: true });
});

test("reindex clears replaced-chain discoveries and rescans from genesis in one run", async () => {
  seedScanState({
    schemaVersion: 4,
    lastSeenTxId: 147_262,
    // Old releases retained the high cursor but overwrote this observation
    // with the replacement chain's low tip on every zero-work scan.
    lastChainTip: 5,
    listings: { [`stor-${"a".repeat(40)}`]: `0x${"b".repeat(64)}` },
    deals: {},
  });
  store.recordArtifactFailure(`stor-${"c".repeat(40)}`, "listing", "STORAGE_UNREADABLE", "old chain", 1);
  const logs: string[] = [];

  const result = await reindexAll({ log: (line) => logs.push(line), nodeDeployment: onPinnedChain });

  assert.equal(result.cursor, 3, "finality depth leaves the newest two transactions for replay");
  assert.equal(store.loadScanState().schemaVersion, SCAN_STATE_SCHEMA_VERSION);
  assert.deepEqual(Object.keys(store.loadScanState().listings), []);
  assert.equal(store.indexerDiagnostics().deadLetters, 0);
  assert.match(logs[0] ?? "", /chain replacement detected/);
});

const OLD_CHAIN = "a".repeat(64);
const NEW_CHAIN = "b".repeat(64);
const oldAnchor = `stor-${"a".repeat(40)}`;
const oldMarker = `stor-${"2".repeat(40)}`;
const oldContentHash = "e".repeat(64);
const replacedChainSeller = (): SellerRecord => {
  const seller = `did:demos:agent:${"a".repeat(64)}`;
  return {
    primaryClaim: seller, displayName: "old-chain-seller", cci: [], deals: [], registeredAt: 1, lastIndexedAt: 1,
    reputation: { completed: 0, totalAgreements: 0, completionRate: null },
    listings: [{
      listingId: "old", version: 1, contentHash: oldContentHash, anchor: { kind: "storage-program", locator: `stor-${"1".repeat(40)}` },
      seller: { primaryClaim: seller, displayName: "old-chain-seller" },
      offering: { title: "old", category: "services.test", tags: [] }, pricing: {}, status: "revoked", catalogObservedAt: 1,
      revocation: { sellerPrimaryClaim: seller, listingId: "old", listingVersion: 1, listingContentHash: oldContentHash,
        logicalAddress: `dacs1-revoked:${encodeURIComponent(seller)}:old:v1`,
        markerAnchor: { kind: "storage-program", locator: oldMarker }, markerContentHash: "d".repeat(64) },
    }],
  };
};
/** A complete pass's state on the old chain: a discovered listing, a program binding and a verified marker. */
const oldChainState = () => ({
  chainIdentity: OLD_CHAIN, schemaVersion: SCAN_STATE_SCHEMA_VERSION, lastSeenTxId: 100, lastChainTip: 100,
  listings: { [oldAnchor]: `0x${"b".repeat(64)}` }, deals: {},
  programs: { [`0x${"b".repeat(64)}\ndacs1:listing:old`]: oldAnchor },
  revocations: { [oldContentHash]: [oldMarker] }, verifiedRevocations: { [oldContentHash]: [oldMarker] },
});
const emptyCatalog = { catalogVersion: "1" as const, generatedAt: 1, sellers: [] };
const lastRunRow = () => {
  const db = new Database(join(dataDirectory, "directory.sqlite"), { readonly: true });
  try {
    return db.prepare("SELECT status, error, txs_scanned, to_tx FROM scan_runs ORDER BY id DESC LIMIT 1").get() as
      { status: string; error: string | null; txs_scanned: number; to_tx: number | null };
  } finally { db.close(); }
};
/** Nothing the replaced chain produced is left in the scan state, the catalog or the artifact tables. */
const assertNothingFromOldChain = () => {
  const state = store.loadScanState();
  assert.deepEqual(Object.keys(state.listings), []);
  assert.deepEqual(Object.keys(state.programs), []);
  assert.deepEqual(Object.keys(state.revocations ?? {}), []);
  assert.equal(Object.hasOwn(state.verifiedRevocations ?? {}, oldContentHash), false);
  assert.deepEqual(store.loadCatalog().sellers, []);
  assert.deepEqual(store.indexerDiagnostics().artifacts, {});
};

test("a node that is refused or cannot be read fails the pass and changes nothing", async () => {
  store.saveRegistrations([]);
  seedScanState(oldChainState());
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
  store.recordArtifactFailure(`stor-${"c".repeat(40)}`, "listing", "STORAGE_UNREADABLE", "kept", 5);
  const before = { state: store.loadScanState(), catalog: store.loadStoredCatalog(), artifacts: store.indexerDiagnostics().artifacts };
  let nodeReads = 0;
  globalThis.fetch = async () => { nodeReads++; throw new Error("the refused pass read the node"); };
  const refusals: Array<[typeof catalogNodeDeployment, RegExp]> = [
    [async () => ({ ok: false, reason: `Demos node serves chain ${NEW_CHAIN}, not the pinned chain` }), /catalog not updated: WRONG_CHAIN: /],
    [async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, /catalog not updated: NODE_TIMEOUT: /],
    [async () => { throw new Error("Demos genesis block has no stable chain identity"); }, /catalog not updated: GENESIS_UNREADABLE: /],
  ];
  try {
    for (const [nodeDeployment, cause] of refusals) {
      await assert.rejects(reindexAll({ log: () => {}, nodeDeployment }), cause);
      assert.deepEqual(store.loadScanState(), before.state);
      assert.deepEqual(store.loadStoredCatalog(), before.catalog);
      assert.deepEqual(store.indexerDiagnostics().artifacts, before.artifacts);
      const run = lastRunRow();
      assert.equal(run.status, "failed", "the public status shows the refusal");
      assert.match(String(run.error), cause);
      assert.equal(run.txs_scanned, 0);
    }
    assert.equal(nodeReads, 0);
  } finally {
    serveFiveTransactions();
  }
});

test("a re-pin empties the catalog first and carries nothing from the replaced chain into the rebuild", async () => {
  store.saveRegistrations([]);
  seedScanState(oldChainState());
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
  store.recordArtifactFailure(`stor-${"c".repeat(40)}`, "listing", "STORAGE_UNREADABLE", "old chain", 1);
  // The rebuild's first scan fails: the old catalog is already gone and the reset stays due.
  globalThis.fetch = async () => { throw new Error("node unavailable"); };
  await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(NEW_CHAIN) }), /chain scan failed/);
  assertNothingFromOldChain();
  assert.equal(readyChain(), undefined);
  assert.equal(store.loadScanState().schemaVersion, 0);

  serveFiveTransactions();
  const logs: string[] = [];
  await reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeOnChain(NEW_CHAIN) });
  assertNothingFromOldChain();
  assert.equal(readyChain(), NEW_CHAIN);
  assert.equal(store.loadScanState().schemaVersion, SCAN_STATE_SCHEMA_VERSION);
  assert.equal(logs.some((line) => line.includes("chain replacement detected")), false, "the replacement is detected once");
});

test("a re-pin interrupted after each reset step converges on the next pass", async () => {
  serveFiveTransactions();
  const resetState = { schemaVersion: 0, lastSeenTxId: 0, listings: {}, deals: {} };
  // What a crash leaves: after the empty catalog is saved (a), after the artifacts are cleared (b),
  // after the reset state is saved (c).
  for (const step of ["a", "b", "c"] as const) {
    store.saveRegistrations([]);
    store.saveCatalog(emptyCatalog);
    store.recordArtifactFailure(`stor-${"c".repeat(40)}`, "listing", "STORAGE_UNREADABLE", "old chain", 1);
    if (step !== "a") store.clearChainDerivedArtifacts();
    seedScanState(step === "c" ? resetState : oldChainState());
    await reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(NEW_CHAIN) });
    assertNothingFromOldChain();
    assert.equal(readyChain(), NEW_CHAIN, step);
    assert.equal(store.loadScanState().schemaVersion, SCAN_STATE_SCHEMA_VERSION, step);
  }
});

/** Serve twelve transactions, at most three per call, honouring the requested start and limit. */
function serveTwelveTransactions(starts: Array<number | string>): void {
  globalThis.fetch = async (_input, init) => {
    const block = pinnedNodeAnswer(init?.body);
    if (block) return block;
    const { start, limit } = JSON.parse(String(init?.body)).params[0].data;
    starts.push(start);
    const first = start === "latest" ? 12 : start;
    return Response.json({ result: 200, response: transactions(...Array.from({ length: Math.min(limit, 3, first) }, (_, i) => first - i)) });
  };
}

test("a replay longer than DACS_SCAN_MAX_TXS fails closed and records no chain until a complete pass", async () => {
  const CHAIN = "e".repeat(64);
  serveTwelveTransactions([]);
  process.env.DACS_SCAN_MAX_TXS = "4";
  try {
    // A legacy cache with no recorded chain records none, keeps its discoveries and keeps serving its catalog.
    store.saveRegistrations([]);
    seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, lastSeenTxId: 8, listings: { [oldAnchor]: `0x${"b".repeat(64)}` }, deals: {} });
    store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
    const legacyCatalog = store.loadCatalog();
    await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(CHAIN) }), /DACS_SCAN_MAX_TXS=4/);
    assert.equal(readyChain(), undefined);
    assert.equal(store.loadScanState().schemaVersion, SCAN_STATE_SCHEMA_VERSION);
    assert.deepEqual(Object.keys(store.loadScanState().listings), [oldAnchor]);
    assert.deepEqual(store.loadCatalog(), legacyCatalog);

    // A re-pin stays reset: no chain, an old schema, an empty catalog.
    seedScanState(oldChainState());
    await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(CHAIN) }), /DACS_SCAN_MAX_TXS=4/);
    assert.equal(readyChain(), undefined);
    assert.equal(store.loadScanState().schemaVersion, 0);
    assert.deepEqual(store.loadCatalog().sellers, []);
  } finally {
    delete process.env.DACS_SCAN_MAX_TXS;
  }
  // With a cap that covers the history, one pass records the chain and the schema together.
  await reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(CHAIN) });
  assert.equal(readyChain(), CHAIN);
  assert.equal(store.loadScanState().schemaVersion, SCAN_STATE_SCHEMA_VERSION);
  assert.equal(store.loadScanState().lastSeenTxId, 10);
  serveFiveTransactions();
});

// No recorded chain is not proof of another chain (an upgrade, a withheld chain): deleting the evidence
// would republish a withdrawn Listing whose marker is now unreadable (RB-3), so it replays and keeps it.
test("a state with no recorded chain replays from genesis and keeps its evidence; the next pass is incremental", async () => {
  const fromTx = () => {
    const db = new Database(join(dataDirectory, "directory.sqlite"), { readonly: true });
    try { return (db.prepare("SELECT from_tx FROM scan_runs ORDER BY id DESC LIMIT 1").get() as { from_tx: number }).from_tx; }
    finally { db.close(); }
  };
  store.saveRegistrations([]);
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, lastSeenTxId: 3, lastChainTip: 5,
    listings: { [oldAnchor]: `0x${"b".repeat(64)}` }, deals: {}, verifiedRevocations: { [oldContentHash]: [oldMarker] } });
  store.recordArtifactFailure(`stor-${"c".repeat(40)}`, "listing", "STORAGE_UNREADABLE", "unknown chain", 1);
  const logs: string[] = [];
  await reindexAll({ log: (line) => logs.push(line), nodeDeployment: onPinnedChain });
  assert.equal(fromTx(), 0, "replayed from genesis");
  assert.ok(logs.includes("no chain is recorded for the cached state; replaying history from genesis"));
  assert.equal(logs.some((line) => line.includes("cleared chain-derived cache")), false);
  assert.equal(Object.hasOwn(store.loadScanState().listings, oldAnchor), true, "discoveries are kept");
  assert.deepEqual(store.loadScanState().verifiedRevocations?.[oldContentHash], [oldMarker]);
  assert.notDeepEqual(store.indexerDiagnostics().artifacts, {}, "artifacts are kept");
  await reindexAll({ log: () => {}, nodeDeployment: onPinnedChain });
  assert.equal(fromTx(), 1, "the recorded chain makes the next pass incremental");
});

test("a re-pin or legacy reset whose node changes chain before the reset changes nothing", async () => {
  serveFiveTransactions();
  for (const [name, saved] of [["re-pin", oldChainState()], ["legacy", { ...oldChainState(), chainIdentity: undefined }]] as const) {
    store.saveRegistrations([]);
    seedScanState(saved);
    store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
    store.recordArtifactFailure(`stor-${"c".repeat(40)}`, "listing", "STORAGE_UNREADABLE", "kept", 5);
    const before = { state: store.loadScanState(), catalog: store.loadStoredCatalog(), artifacts: store.indexerDiagnostics().artifacts };
    await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeServingInTurn(NEW_CHAIN, OLD_CHAIN) }),
      /catalog not updated: the served chain changed during the pass: WRONG_CHAIN: /, name);
    assert.deepEqual(store.loadStoredCatalog(), before.catalog, name);
    assert.deepEqual(store.loadScanState(), before.state, name);
    assert.deepEqual(store.indexerDiagnostics().artifacts, before.artifacts, name);
  }
});

test("same-chain tip regression resets only beyond the configured threshold", async () => {
  const CHAIN = "d".repeat(64);
  for (const [previousTip, reset] of [[2000, true], [500, false]] as const) {
    // An earlier zero-work pass retained the cursor but stored the replacement's low tip.
    seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: CHAIN, lastSeenTxId: previousTip, lastChainTip: 5,
      listings: { [oldAnchor]: `0x${"b".repeat(64)}` }, deals: {} });
    const logs: string[] = [];
    await reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeOnChain(CHAIN) });
    assert.equal(Object.hasOwn(store.loadScanState().listings, oldAnchor), !reset);
    assert.equal(logs.some((line) => line.includes("chain replacement detected")), reset);
    assert.equal(readyChain(), CHAIN);
  }
});

test("after a tip-regression reset, the published cursor time is this run's, not the old cursor's", async () => {
  const CHAIN = "e".repeat(64);
  store.saveRegistrations([]);
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: CHAIN, lastSeenTxId: 5000, lastChainTip: 1,
    cursorAdvancedAt: 123, listings: {}, deals: {} });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [],
    scanProgress: { cursor: 5000, tip: 5000, lag: 0, cursorAdvancedAt: 123, lastSuccessfulFullScanAt: 124, fromTx: 4998 } });
  // One transaction, inside the finality depth: the reset cursor cannot advance in this pass.
  serveTransactions(1);
  const before = Date.now();
  try {
    const logs: string[] = [];
    await reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeOnChain(CHAIN) });
    assert.equal(logs.some((line) => line.includes("chain replacement detected")), true);
    const progress = store.loadCatalog().scanProgress!;
    assert.equal(progress.cursor, 0);
    assert.ok(progress.cursorAdvancedAt !== null && progress.cursorAdvancedAt >= before, `cursorAdvancedAt ${progress.cursorAdvancedAt} is from the old cursor`);
  } finally {
    serveFiveTransactions();
  }
});

test("a tip-regression reset that cannot move the cursor and has no larger published cursor still publishes this run's time", async () => {
  const CHAIN = "e".repeat(64);
  store.saveRegistrations([]);
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: CHAIN, lastSeenTxId: 5000, lastChainTip: 1,
    cursorAdvancedAt: 123, listings: {}, deals: {} });
  // No published scanProgress: only the reset itself can make this pass's cursor time current.
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [] });
  serveTransactions(1);
  const before = Date.now();
  try {
    const logs: string[] = [];
    await reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeOnChain(CHAIN) });
    assert.equal(logs.some((line) => line.includes("chain replacement detected")), true);
    const progress = store.loadCatalog().scanProgress!;
    assert.equal(progress.cursor, 0);
    assert.ok(progress.cursorAdvancedAt !== null && progress.cursorAdvancedAt >= before, `cursorAdvancedAt ${progress.cursorAdvancedAt} is not this run's`);
  } finally {
    serveFiveTransactions();
  }
});

test("a tip-regression reset pass that fails leaves the next pass publishing that run's time, not the old cursor's", async () => {
  const CHAIN = "d".repeat(64);
  store.saveRegistrations([]);
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: CHAIN, lastSeenTxId: 5000, lastChainTip: 1,
    cursorAdvancedAt: 123, listings: {}, deals: {} });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [],
    scanProgress: { cursor: 5000, tip: 5000, lag: 0, cursorAdvancedAt: 123, lastSuccessfulFullScanAt: 124, fromTx: 4998 } });
  // The tip read succeeds and triggers the reset; the history walk then fails, so nothing is published.
  let calls = 0;
  globalThis.fetch = async () => {
    if (++calls > 1) throw new Error("synthetic node outage");
    return Response.json({ result: 200, response: transactions(1) });
  };
  const before = Date.now();
  try {
    await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(CHAIN) }));
    assert.equal(store.loadScanState().lastSeenTxId, 0, "the reset was saved");
    assert.equal(store.loadStoredCatalog().scanProgress?.cursor, 5000, "nothing was published");
    assert.equal(store.loadCatalog().generatedAt, 0, "the list from before the reset is hidden");
    serveTransactions(1);
    await reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(CHAIN) });
    const progress = store.loadCatalog().scanProgress!;
    assert.equal(progress.cursor, 0);
    assert.ok(progress.cursorAdvancedAt !== null && progress.cursorAdvancedAt >= before, `cursorAdvancedAt ${progress.cursorAdvancedAt} is from the old cursor`);
  } finally {
    serveFiveTransactions();
  }
});

test("after a re-pin pass that fails, the next pass publishes no cursor time until the cursor moves", async () => {
  store.saveRegistrations([]);
  seedScanState({ ...oldChainState(), cursorAdvancedAt: 123 });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [],
    scanProgress: { cursor: 5000, tip: 5000, lag: 0, cursorAdvancedAt: 123, lastSuccessfulFullScanAt: 124, fromTx: 4998 } });
  globalThis.fetch = async () => { throw new Error("node unavailable"); };
  try {
    await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(NEW_CHAIN) }), /chain scan failed/);
    assert.equal(store.loadCatalog().scanProgress, undefined, "the re-pin emptied the catalog");
    // One transaction, inside the finality depth: the cursor cannot advance in this pass.
    serveTransactions(1);
    await reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(NEW_CHAIN) });
    const progress = store.loadCatalog().scanProgress!;
    assert.equal(progress.cursor, 0);
    assert.equal(progress.cursorAdvancedAt, null, "unknown, never the old cursor's 123");
  } finally {
    serveFiveTransactions();
  }
});

// A node re-pointed after the gate: the pass fails before it saves what it read since.
const CHANGED_CHAIN = "c".repeat(64);
const servedChainChanged = /catalog not updated: the served chain changed during the pass: WRONG_CHAIN: /;

test("a node that changes chain during the history scan fails the pass before its reads are saved", async () => {
  serveFiveTransactions();
  store.saveRegistrations([]);
  seedScanState({ ...oldChainState(), chainIdentity: NEW_CHAIN });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
  const before = { state: store.loadScanState(), catalog: store.loadStoredCatalog(), artifacts: store.indexerDiagnostics().artifacts };
  await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeServingInTurn(NEW_CHAIN, NEW_CHAIN, CHANGED_CHAIN) }), servedChainChanged);
  assert.deepEqual(store.loadScanState(), before.state);
  assert.deepEqual(store.loadStoredCatalog(), before.catalog);
  assert.deepEqual(store.indexerDiagnostics().artifacts, before.artifacts);
  assert.equal(lastRunRow().status, "failed");
});

test("a node that changes chain while sellers are indexed saves no catalog and records no chain", async () => {
  serveFiveTransactions();
  store.saveRegistrations([]);
  store.clearChainDerivedArtifacts();
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, lastSeenTxId: 3, listings: {}, deals: {} });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
  const catalog = store.loadStoredCatalog();
  await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeServingInTurn(NEW_CHAIN, NEW_CHAIN, NEW_CHAIN, CHANGED_CHAIN) }),
    servedChainChanged);
  assert.deepEqual(store.loadStoredCatalog(), catalog);
  assert.equal(readyChain(), undefined);
  assert.equal(lastRunRow().status, "failed");
});

test("a pass that fails after scanning records the saved cursor as its run's end, not the one it reached", async () => {
  serveFiveTransactions();
  store.saveRegistrations([]);
  store.clearChainDerivedArtifacts();
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, lastSeenTxId: 0, listings: {}, deals: {} });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [replacedChainSeller()] });
  await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeServingInTurn(NEW_CHAIN, NEW_CHAIN, NEW_CHAIN, CHANGED_CHAIN) }),
    servedChainChanged);
  const run = lastRunRow();
  assert.equal(run.status, "failed");
  assert.equal(run.txs_scanned, 3, "the pass scanned past the saved cursor before it failed");
  assert.equal(store.loadScanState().lastSeenTxId, 0, "the failed pass saved no cursor");
  assert.equal(run.to_tx, 0, "the failed run records the saved cursor");
});

test("a pass that fails after saving the catalog records the cursor it saved", async () => {
  serveFiveTransactions();
  store.saveRegistrations([]);
  store.clearChainDerivedArtifacts();
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, lastSeenTxId: 0, listings: {}, deals: {} });
  store.saveCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [] });
  const log = (line: string) => { if (line.startsWith("catalog written")) throw new Error("log sink failed"); };
  await assert.rejects(reindexAll({ log, nodeDeployment: nodeOnChain(NEW_CHAIN) }), /log sink failed/);
  const saved = store.loadScanState().lastSeenTxId;
  assert.ok(saved > 0, "the catalog and its cursor were saved before the failure");
  assert.equal(lastRunRow().to_tx, saved);
});

test("a reset pass that fails records the reset cursor it saved, not the cursor before the reset", async () => {
  const CHAIN = "d".repeat(64);
  store.saveRegistrations([]);
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: CHAIN, lastSeenTxId: 5000, lastChainTip: 1,
    listings: {}, deals: {} });
  // The tip read succeeds and triggers the reset; the history walk then fails.
  let calls = 0;
  globalThis.fetch = async () => {
    if (++calls > 1) throw new Error("synthetic node outage");
    return Response.json({ result: 200, response: transactions(1) });
  };
  try {
    await assert.rejects(reindexAll({ log: () => {}, nodeDeployment: nodeOnChain(CHAIN) }));
    assert.equal(store.loadScanState().lastSeenTxId, 0, "the reset was saved");
    assert.equal(lastRunRow().to_tx, 0);
  } finally {
    serveFiveTransactions();
  }
});

test("a low tip read after the node changed chain does not reset the cache", async () => {
  serveFiveTransactions();
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: NEW_CHAIN, lastSeenTxId: 2000, lastChainTip: 5,
    listings: { [oldAnchor]: `0x${"b".repeat(64)}` }, deals: {} });
  const state = store.loadScanState();
  const logs: string[] = [];
  await assert.rejects(reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeServingInTurn(NEW_CHAIN, CHANGED_CHAIN) }),
    servedChainChanged);
  assert.deepEqual(store.loadScanState(), state);
  assert.equal(logs.some((line) => line.includes("chain replacement detected")), false);
  assert.equal(lastRunRow().status, "failed");
});

test("an anchor backfill read while the node served another chain is deferred, not saved", async () => {
  serveFiveTransactions();
  store.saveRegistrations([]);
  store.clearChainDerivedArtifacts();
  store.recordArtifact({ locator: `stor-${"9".repeat(40)}`, kind: "bundle", profile: "dacs-v0.1", contentHash: "9".repeat(64),
    observedAt: 1, data: {} });
  seedScanState({ schemaVersion: SCAN_STATE_SCHEMA_VERSION, chainIdentity: NEW_CHAIN, lastSeenTxId: 3, listings: {}, deals: {} });
  const logs: string[] = [];
  // Gate, admission, history scan, backfill, then indexing: only the backfill saw the other chain.
  await reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeServingInTurn(NEW_CHAIN, NEW_CHAIN, NEW_CHAIN, CHANGED_CHAIN, NEW_CHAIN) });
  assert.ok(logs.some((line) => /^SR-2 anchor backfill deferred: the served chain changed during the pass: WRONG_CHAIN: /.test(line)));
  assert.equal(store.loadScanState().anchorBackfillComplete, false, "the backfill's progress is not saved");
});

test("a pass on a node with build drift logs the warning and completes", async () => {
  const warning = `Demos node build ${"f".repeat(40)} is not pinned`;
  const logs: string[] = [];
  await reindexAll({ log: (line) => logs.push(line), nodeDeployment: nodeOnChain("d".repeat(64), warning) });
  assert.ok(logs.includes(`node build warning: ${warning}`));
});
