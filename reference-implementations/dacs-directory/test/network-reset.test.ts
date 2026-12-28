import { isolatedDataDir } from "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";

process.env.DEMOS_RPC = "https://node.test";
process.env.DACS_ADMIN_TOKEN = "network-reset-test";
process.env.DACS_SCAN_FINALITY_DEPTH = "2";
const { asSavedByAnEarlierRelease, db, emptyIndex, failedRun, killAt, LAST_UPDATED, lastRunStart, listedIds, newNetwork, node, run,
  shown, shownDuringRun, standInGate, statusBody, store } = await import("./fixtures/indexed-network.js");
const { CreateHistory, historyListing, historySeller } = await import("./fixtures/rig-create-history.js");
const { resetScenarios } = await import("./fixtures/reset-scenarios.js");
const { locator, revocationMarker } = await import("./fixtures/kit-listing.js");
const { blockToSave } = await import("../src/catalog/savedBlock.js");
const { SCAN_STATE_SCHEMA_VERSION } = await import("../src/catalog/scanState.js");
const { POST: indexNow } = await import("../app/api/dacs/index-now/route.js");

const savedBlock = CreateHistory.blockOf(5);

/** An index over "old" and six transfers: its saved position is transaction 5. */
async function indexed(): Promise<void> {
  emptyIndex();
  node.history.create(historyListing("old"));
  node.history.transfers(6);
  await run();
  assert.deepEqual(listedIds(), ["old"]);
}
/** Everything a failed run must leave as it was. */
const kept = () => ({ catalog: store.loadStoredCatalog(), position: store.loadScanState().lastSeenTxId,
  block: store.loadScanState().chainBlock, chain: store.loadCatalogChain() });

resetScenarios();

test("an ordinary run reads the saved block and the new block and publishes the same list", async () => {
  await indexed();
  /** The published list without the times each run writes. */
  const published = () => store.loadCatalog().sellers.map(({ primaryClaim, displayName, deals, listings }) => ({
    primaryClaim, displayName, deals, listings: listings.map(({ catalogObservedAt: _at, reputationHint: _hint, ...listing }) => listing) }));
  const before = published();
  // The gate reads block 1 in every check; the index adds the other reads.
  const added = async () => {
    node.history.blockReads = [];
    await run();
    return node.history.blockReads.filter((number) => number !== 1);
  };
  assert.deepEqual(await added(), [savedBlock, savedBlock], "a run without new transactions");
  node.history.transfers(3);
  assert.deepEqual(await added(), [savedBlock, CreateHistory.blockOf(8), savedBlock], "a run with new transactions");
  assert.deepEqual(published(), before);
  assert.equal(lastRunStart(), 3);
});

const refusal = (response: unknown, status = 200) => () => Response.json(response, { status });
for (const [fault, reply, reason] of [
  ["an HTTP error", refusal({}, 503), /503/],
  ["an error answer", refusal({ result: 400, response: "error" }), /400/],
  ["an answer without a block", refusal({ result: 200 }), /no answer/],
  ["a block without a hash", () => node.history.confirmedBlock(5, { hash: undefined }), /not a confirmed block/],
  ["a block with a malformed hash", () => node.history.confirmedBlock(5, { hash: "12" }), /not a confirmed block/],
  ["another block than asked for", () => node.history.confirmedBlock(6), /not a confirmed block/],
  ["a block that is not confirmed", () => node.history.confirmedBlock(5, { status: "pending" }), /not a confirmed block/],
  ["an oversized answer", refusal({ result: 200, response: "x".repeat(2 * 1024 * 1024) }), /too large|exceeds|size/i],
  ["a timeout", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, /timeout/],
] as const) {
  test(`a saved block that cannot be read fails the run and clears nothing: ${fault}`, async () => {
    await indexed();
    const before = kept();
    node.history.transfers(4);
    node.history.blockReplies.set(savedBlock, reply);
    const failure = await failedRun();
    assert.match(failure, /block 1005/, "the reason names the block");
    assert.match(failure, reason);
    assert.deepEqual(kept(), before);
    assert.deepEqual(listedIds(), ["old"]);
    const page = await shown();
    assert.equal(page.state, "update-failed");
    assert.match(page.page, LAST_UPDATED);
    node.history.blockReplies.clear();
    await run();
    assert.equal(lastRunStart(), 3, "the next run is an ordinary one");
  });
}

test("every read of the check has a deadline", async (t) => {
  await indexed();
  node.history.transfers(4);
  const deadlines: Array<AbortSignal | null | undefined> = [];
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(init?.body).includes("getBlockByNumber")) deadlines.push(init?.signal);
    return answer(input, init);
  });
  await run({ nodeDeployment: standInGate });
  assert.equal(deadlines.length, 3, "the saved block, the new block and the saved block again before publishing");
  assert.ok(deadlines.every((signal) => signal instanceof AbortSignal));
});

for (const [name, silence, reason] of [
  ["block 1", () => node.history.blockReplies.set(1, () => new Response("", { status: 503 })), /block 1 could not be read/],
  ["its newest transaction", () => { node.history.historyReply = () => new Response("", { status: 503 }); }, /newest transaction could not be read/],
] as const) {
  test(`a missing saved block is no reset while the node does not answer for ${name}`, async () => {
    await indexed();
    const before = kept();
    node.history = newNetwork("second");
    node.history.create(historyListing("new"));
    node.history.transfers(2);
    silence();
    const failure = await failedRun({ nodeDeployment: standInGate });
    assert.match(failure, /has no block 1005/);
    assert.match(failure, reason);
    assert.deepEqual(kept(), before);
    assert.deepEqual(listedIds(), ["old"]);
  });
}

const noSuchBlock = () => Response.json({ result: 200, response: null });
/** Answer the first read of the saved block with "no such block" and every later one with `then`. */
function missingOnce(then: () => Response): void {
  let reads = 0;
  node.history.blockReplies.set(savedBlock, () => ++reads === 1 ? noSuchBlock() : then());
}
for (const [name, then, reason] of [
  ["the second reading gives the block", () => node.history.confirmedBlock(5), /has no block 1005, and it gave that block when asked again/],
  ["the second reading fails", () => new Response("", { status: 503 }), /has no block 1005, and block 1005 could not be read: .*503/],
] as const) {
  test(`one "no such block" answer on an unchanged network clears nothing: ${name}`, async () => {
    await indexed();
    const before = kept();
    node.history.transfers(2);
    missingOnce(then);
    assert.match(await failedRun(), reason);
    assert.deepEqual(kept(), before);
    assert.deepEqual(listedIds(), ["old"]);
    assert.equal((await shown()).state, "update-failed");
    node.history.blockReplies.clear();
    await run();
    assert.equal(lastRunStart(), 3, "the next run is an ordinary one");
  });
}

test("a network restored from an older copy is noticed by the far-below rule after a run that failed on the block", async () => {
  await indexed();
  process.env.DACS_SCAN_RESET_THRESHOLD = "2";
  node.history = newNetwork("second", "first");
  node.history.create(historyListing("new"));
  node.history.transfers(2);
  assert.match(await failedRun(), /may only be behind/);
  assert.deepEqual(listedIds(), ["old"], "one observation is not enough");
  assert.equal(store.loadScanState().lastChainTip, 3, "the failed run leaves the observation the rule needs");
  const page = await shown();
  assert.equal(page.state, "update-failed");
  assert.match(page.page, LAST_UPDATED);
  assert.deepEqual(await shownDuringRun(), { listed: [], state: "network-reset",
    page: "The network was reset. The index is being rebuilt.", green: false });
  assert.deepEqual(listedIds(), ["new"]);
  assert.equal((await shown()).page, "2 txs behind chain");
});

test("a run stopped before its save keeps the earlier position and block together", async () => {
  await indexed();
  const before = kept();
  node.history.transfers(4);
  // The fourth look at the gate is the last check before the save.
  let looks = 0;
  await killAt((point) => ({ nodeDeployment: () => ++looks === 4 ? point() : standInGate() }));
  assert.equal(store.loadScanState().lastSeenTxId, before.position);
  assert.deepEqual(store.loadScanState().chainBlock, before.block);
  await run();
  assert.equal(store.loadScanState().lastSeenTxId, 9);
  assert.equal(store.loadScanState().chainBlock?.number, CreateHistory.blockOf(9));
});

test("a verified withdrawal survives a reset of the same chain identity", async () => {
  emptyIndex();
  const withdrawn = historyListing("withdrawn");
  node.history.create(withdrawn);
  node.history.program(locator(1), historySeller.owner, "withdrawal", revocationMarker(historySeller, withdrawn, Date.now()));
  node.history.transfers(4);
  await run();
  assert.equal(store.loadCatalog().sellers[0].listings[0].status, "revoked");
  // The new network has the Listing again; its marker is not readable there.
  node.history = newNetwork("second");
  node.history.create(withdrawn);
  node.history.transfers(20);
  await run();
  assert.equal(lastRunStart(), 0);
  assert.deepEqual(listedIds(), [], "the withdrawn Listing is not offered again");
});

const askIndexNow = () => indexNow(new NextRequest("https://directory.test/api/dacs/index-now", { method: "POST",
  headers: { authorization: "Bearer network-reset-test", "content-type": "application/json" },
  body: JSON.stringify({ claim: historySeller.claim }) }));
/** An index over a registered seller, so index-now has something to index. */
async function indexedRegistration(): Promise<void> {
  await indexed();
  store.saveRegistrations([{ primaryClaim: historySeller.claim, displayName: "History", listingAnchors: [] }]);
}

test("index-now hides the old list when the saved block has another hash", async () => {
  await indexedRegistration();
  node.history = newNetwork("second");
  node.history.transfers(20);
  const reply = await askIndexNow();
  assert.equal(reply.status, 409);
  assert.match((await reply.json()).error, /The network was reset/);
  assert.deepEqual(listedIds(), []);
  assert.equal((await shown()).state, "network-reset");
});

test("index-now saves no reset when the node changes its network while the saved block is read", async () => {
  await indexedRegistration();
  const before = kept();
  node.history.blockReplies.set(savedBlock, () => {
    node.history.chainIdentity = "e".repeat(64);
    return node.history.confirmedBlock(5, { hash: "f".repeat(64) });
  });
  const reply = await askIndexNow();
  assert.equal(reply.status, 409);
  assert.match((await reply.json()).error, /WRONG_CHAIN/);
  assert.deepEqual(kept(), before);
});

test("index-now changes nothing while the saved block cannot be read", async () => {
  await indexedRegistration();
  const before = kept();
  node.history.blockReplies.set(savedBlock, () => new Response("", { status: 503 }));
  const reply = await askIndexNow();
  assert.equal(reply.status, 503);
  assert.match((await reply.json()).error, /block 1005 could not be read/);
  assert.deepEqual(kept(), before);
  node.history.blockReplies.clear();
  assert.equal((await askIndexNow()).status, 200);
});

test("index-now clears nothing after one \"no such block\" answer on an unchanged network", async () => {
  await indexedRegistration();
  const before = kept();
  node.history.transfers(2);
  missingOnce(() => node.history.confirmedBlock(5));
  const reply = await askIndexNow();
  assert.equal(reply.status, 503);
  assert.match((await reply.json()).error, /it gave that block when asked again/);
  assert.deepEqual(kept(), before);
});

// ── A history that changes between the scan and the read of the new position's block ──

/** `listing` is withdrawn right after it was created; 20 transfers follow. Its transactions have hashes of their own. */
function restoredWithWithdrawal(listing: ReturnType<typeof historyListing>): typeof node.history {
  const restored = newNetwork("second", "first");
  restored.create(listing);
  restored.program(locator(1), historySeller.owner, "withdrawal", revocationMarker(historySeller, listing, Date.now()));
  restored.transfers(20);
  for (const row of restored.rows.slice(1)) row.hash = row.id.toString(16).padStart(64, "b");
  return restored;
}

test("a block of another history is not saved with the position the scan read", async () => {
  emptyIndex();
  // A verified withdrawal is kept for good, so each test that withdraws a Listing has its own.
  const listing = historyListing("switched");
  node.history.create(listing);
  node.history.transfers(6);
  await run();
  assert.deepEqual(listedIds(), ["switched"]);
  const before = kept();
  node.history.transfers(4);
  node.history.blockReplies.set(CreateHistory.blockOf(9), () => {
    node.history = restoredWithWithdrawal(listing);
    return node.history.confirmedBlock(9);
  });
  assert.match(await failedRun(), /block 1009 does not list transaction 9/);
  assert.deepEqual({ position: store.loadScanState().lastSeenTxId, block: store.loadScanState().chainBlock },
    { position: before.position, block: before.block });
  await run();
  assert.equal(lastRunStart(), 0, "the next run notices the other history");
  assert.deepEqual(listedIds(), [], "and applies its withdrawal");
});

const positionAndBlock = () => ({ position: store.loadScanState().lastSeenTxId, block: store.loadScanState().chainBlock });

test("a block of another history is not saved when the history the scan read answers again right after it", async () => {
  emptyIndex();
  const listing = historyListing("alternating");
  node.history.create(listing);
  node.history.transfers(6);
  await run();
  const before = positionAndBlock();
  node.history.transfers(4);
  const other = restoredWithWithdrawal(listing);
  // The other history gives the block, the one the scan read gives the transaction, and then the other one stays.
  node.history.blockReplies.set(CreateHistory.blockOf(9), () => other.confirmedBlock(9));
  node.history.historyReply = ({ start }) => {
    if (start !== 9) return undefined;
    const row = node.history.rows[8];
    node.history = other;
    return Response.json({ result: 200, response: [row] });
  };
  const outcome = await run().then(() => "completed", (error: Error) => error.message);
  const after = positionAndBlock();
  node.history = other;
  await run();
  assert.deepEqual(listedIds(), [], "the withdrawal in the other history is applied");
  assert.equal(outcome, "block 1009 does not list transaction 9");
  assert.deepEqual(after, before, "the failed run saves neither position nor block");
  assert.equal(lastRunStart(), 0);
  assert.equal(store.loadScanState().chainBlock?.hash, other.blockHash(CreateHistory.blockOf(20)));
});

test("on the public network a block that leaves the position's transaction out fails the run, and the next run completes", async () => {
  await indexed();
  const before = { ...positionAndBlock(), catalog: store.loadStoredCatalog() };
  node.history.transfers(4);
  node.history.blockReplies.set(CreateHistory.blockOf(9), () =>
    node.history.confirmedBlock(9, { content: { timestamp: 1, ordered_transactions: [] } }));
  assert.equal(await failedRun(), "block 1009 does not list transaction 9");
  assert.deepEqual({ ...positionAndBlock(), catalog: store.loadStoredCatalog() }, before);
  assert.equal((await shown()).state, "update-failed");
  node.history.blockReplies.clear();
  await run();
  const number = CreateHistory.blockOf(9);
  assert.deepEqual(positionAndBlock(), { position: 9,
    block: { number, hash: node.history.blockHash(number), firstHash: node.history.blockHash(1) } });
  assert.deepEqual(listedIds(), ["old"]);
});

test("in private mode a block that leaves the position's transaction out is saved while the node still places it there", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, DACS_DIRECTORY_NETWORK: "rig", DACS_DIRECTORY_RIG_PROFILE: "/fixture",
    DACS_DIRECTORY_HOST: "127.0.0.1", PORT: "8788", NEXT_PUBLIC_DIRECTORY_URL: "http://127.0.0.1:8788",
    DACS_DIRECTORY_DATA: mkdtempSync(join(isolatedDataDir, "private-")) };
  for (const name of ["DEMOS_CHAIN_IDENTITY", "DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC", "NODE_TEST_CONTEXT"]) delete env[name];
  // The network settings are read when the modules load, so private mode needs a process of its own.
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", `
    await import("./test/rig/mock-profile.ts");
    const { failedRun, node, run, standInGate, store } = await import("./test/fixtures/indexed-network.ts");
    const options = { nodeDeployment: standInGate };
    node.history.transfers(6);
    node.history.blockReplies.set(1004, () => node.history.confirmedBlock(4, { content: { timestamp: 1, ordered_transactions: [] } }));
    const refused = [];
    for (const place of [{ blockNumber: 1005 }, { hash: "c".repeat(64) }, { id: 3 }]) {
      node.history.historyReply = ({ start }) => start === 4
        ? Response.json({ result: 200, response: [{ ...node.history.rows[3], ...place }] }) : undefined;
      refused.push(await failedRun(options));
    }
    node.history.historyReply = undefined;
    await run(options);
    const { lastSeenTxId: position, chainBlock: block } = store.loadScanState();
    store.invalidateCatalogChain("e".repeat(64));
    console.log(JSON.stringify({ refused, position, block, hold: store.catalogHold(),
      expected: { number: 1004, hash: node.history.blockHash(1004), firstHash: node.history.blockHash(1) } }));`],
  { encoding: "utf8", env, cwd: new URL("..", import.meta.url).pathname });
  assert.equal(child.status, 0, child.stderr);
  const { refused, position, block, expected, hold } = JSON.parse(child.stdout);
  assert.equal(position, 4);
  assert.deepEqual(block, expected);
  for (const reason of refused) {
    assert.equal(reason, "block 1004 does not list transaction 4, and the node no longer places it there");
  }
  assert.deepEqual(hold, { rebuilding: false, otherNetwork: false }, "private mode does not compare the list's chain");
});

// ── A newer transaction in the saved block's number or a lower one ──

for (const [name, number, scannedHistoryGivesBlock, reason] of [
  ["the saved block's number, and the block leaves it out", 1005, false, "block 1005 does not list transaction 12"],
  ["the saved block's number, and the block that lists it has another hash", 1005, true, "block 1005 has another hash than the saved block"],
  ["a lower block number", 1003, false, "transaction 12 is in block 1003, below the saved block 1005"],
] as const) {
  test(`the position does not move to a transaction of another history in ${name}`, async () => {
    emptyIndex();
    const listing = historyListing(`moved-${number}-${scannedHistoryGivesBlock}`);
    node.history.create(listing);
    node.history.transfers(6);
    await run();
    assert.deepEqual(listedIds(), [listing.listingId]);
    const before = positionAndBlock();
    assert.equal(before.position, 5);
    // The history that stays has the saved block and withdraws the Listing in transaction 8.
    const staying = node.history;
    staying.program(locator(1), historySeller.owner, "withdrawal", revocationMarker(historySeller, listing, Date.now()));
    staying.transfers(20);
    // The other history has the same first five transactions and puts all later ones in block `number`.
    const scanned = newNetwork("second", "first");
    scanned.create(listing);
    scanned.transfers(13);
    for (const row of scanned.rows.slice(5)) Object.assign(row, { blockNumber: number, hash: row.id.toString(16).padStart(64, "b") });
    // The staying history answers the check of the saved block and the other one the scan.
    staying.historyReply = ({ limit }) => {
      if (limit === 1) return undefined;
      staying.historyReply = undefined;
      if (scannedHistoryGivesBlock) staying.blockReplies.set(number, () =>
        scanned.confirmedBlock(5, { content: { timestamp: 1, ordered_transactions: scanned.rows.slice(4).map(({ hash }) => hash) } }));
      return Response.json({ result: 200, response: scanned.rows.slice().reverse() });
    };
    const outcome = await run().then(() => "completed", (error: Error) => error.message);
    const after = positionAndBlock();
    staying.blockReplies.clear();
    await run();
    assert.deepEqual(listedIds(), [], "the withdrawal in the history that stays is applied");
    assert.equal(outcome, reason);
    assert.deepEqual(after, before, "the failed run saves neither position nor block");
    assert.equal(lastRunStart(), 0);
    assert.equal(store.loadScanState().lastSeenTxId, 26);
    assert.equal(store.loadScanState().chainBlock?.hash, staying.blockHash(CreateHistory.blockOf(26)));
  });
}

test("on the public network the position moves to a newer transaction that the saved block lists too", async () => {
  await indexed();
  const { block } = positionAndBlock();
  node.history.rows[5].blockNumber = savedBlock;
  node.history.blockReplies.set(savedBlock, () => node.history.confirmedBlock(5,
    { content: { timestamp: 1, ordered_transactions: [node.history.rows[4].hash, node.history.rows[5].hash] } }));
  node.history.transfers(1);
  node.history.blockReads = [];
  await run();
  assert.deepEqual(positionAndBlock(), { position: 6, block });
  assert.deepEqual(node.history.blockReads.filter((number) => number !== 1), [savedBlock, savedBlock, savedBlock],
    "the saved block is checked at both gates and must list the newer transaction");
  assert.deepEqual(listedIds(), ["old"]);
});

test("a public run without new transactions completes when the saved block leaves its transaction out", async () => {
  await indexed();
  const before = positionAndBlock();
  node.history.blockReplies.set(savedBlock, () =>
    node.history.confirmedBlock(5, { content: { timestamp: 1, ordered_transactions: [] } }));
  node.history.blockReads = [];
  await run();
  assert.deepEqual(positionAndBlock(), before);
  assert.deepEqual(node.history.blockReads.filter((number) => number !== 1), [savedBlock, savedBlock], "the saved block is checked at both gates");
  assert.deepEqual(listedIds(), ["old"]);
});

test("private mode refuses newer transactions omitted from the saved block or placed below it", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, DACS_DIRECTORY_NETWORK: "rig", DACS_DIRECTORY_RIG_PROFILE: "/fixture",
    DACS_DIRECTORY_HOST: "127.0.0.1", PORT: "8788", NEXT_PUBLIC_DIRECTORY_URL: "http://127.0.0.1:8788",
    DACS_DIRECTORY_DATA: mkdtempSync(join(isolatedDataDir, "private-")) };
  for (const name of ["DEMOS_CHAIN_IDENTITY", "DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC", "NODE_TEST_CONTEXT"]) delete env[name];
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", `
    await import("./test/rig/mock-profile.ts");
    const { failedRun, node, run, standInGate, store } = await import("./test/fixtures/indexed-network.ts");
    const saved = [];
    node.history.transfers(6);
    node.history.rows[4].blockNumber = 1004;
    node.history.rows[5].blockNumber = 1003;
    for (let made = 0; made < 3; made++) {
      node.history.blockReads = [];
      const options = { nodeDeployment: standInGate };
      let reason = null;
      if (made) reason = await failedRun(options);
      else await run(options);
      const { lastSeenTxId: position, chainBlock: block } = store.loadScanState();
      saved.push({ position, block, reason, reads: node.history.blockReads.filter((number) => number !== 1) });
      node.history.transfers(1);
    }
    console.log(JSON.stringify({ saved, block: { number: 1004, hash: node.history.blockHash(1004), firstHash: node.history.blockHash(1) } }));`],
  { encoding: "utf8", env, cwd: new URL("..", import.meta.url).pathname });
  assert.equal(child.status, 0, child.stderr);
  const { saved, block } = JSON.parse(child.stdout);
  assert.deepEqual(saved, [
    { position: 4, block, reason: null, reads: [1004] },
    { position: 4, block, reason: "block 1004 does not list transaction 5", reads: [1004, 1004] },
    { position: 4, block, reason: "transaction 6 is in block 1003, below the saved block 1004", reads: [1004] },
  ]);
});

test("on the public network a new block is saved only when it lists the position's transaction", async () => {
  emptyIndex();
  node.history.transfers(3);
  const number = CreateHistory.blockOf(2);
  const firstHash = node.history.blockHash(1);
  const covered = { txId: 2, number, transactionHash: String(node.history.rows[1].hash) };
  assert.deepEqual(await blockToSave(covered, undefined, firstHash), { number, hash: node.history.blockHash(number), firstHash });
  await assert.rejects(blockToSave({ ...covered, transactionHash: "c".repeat(64) }, undefined, firstHash), /does not list transaction 2/);
  node.history.blockReplies.set(number, () => node.history.confirmedBlock(2, { content: undefined }));
  await assert.rejects(blockToSave(covered, undefined, firstHash), /does not list transaction 2/,
    "a block that leaves the transaction out");
  for (const row of [{ blockNumber: number + 1 }, { hash: "c".repeat(64) }, { id: 1 }]) {
    node.history.historyReply = () => Response.json({ result: 200, response: [{ ...node.history.rows[1], ...row }] });
    await assert.rejects(blockToSave(covered, undefined, firstHash), /does not list transaction 2/);
  }
  node.history.historyReply = undefined;
  await assert.rejects(blockToSave({ ...covered, transactionHash: null }, undefined, firstHash), /no valid hash/);
});

// ── A position no checked block proves ──

const dropBlock = () => {
  const { chainBlock: _block, ...state } = store.loadScanState();
  store.saveScanState(state);
};
for (const [name, forget] of [
  ["an older schema", asSavedByAnEarlierRelease],
  ["the current schema without a block", dropBlock],
  ["no recorded chain", () => { dropBlock(); db.exec("DELETE FROM kv_state WHERE key = 'catalog-chain'"); }],
  ["checks saved below the position", () => {
    dropBlock();
    const number = CreateHistory.blockOf(2);
    store.saveScanState({ ...store.loadScanState(), rigCreateProgress: { throughTxId: 2, creates: {}, owed: [],
      block: { number, hash: node.history.blockHash(number), firstHash: node.history.blockHash(1) } } });
  }],
] as const) {
  test(`a restored network below an unproven position is read on from where it ends: ${name}`, async () => {
    emptyIndex();
    const listing = historyListing(`unproven-${name.replaceAll(" ", "-")}`);
    node.history.create(listing);
    node.history.transfers(40);
    await run();
    assert.equal(store.loadScanState().lastSeenTxId, 39);
    node.history = newNetwork("second", "first");
    node.history.create(listing);
    node.history.transfers(4);
    forget();
    await run();
    assert.deepEqual(listedIds(), [listing.listingId]);
    assert.equal(lastRunStart(), 0);
    assert.equal(store.loadScanState().lastSeenTxId, 3, "the position is what the run read, not the old one");
    assert.equal(store.loadScanState().chainBlock?.number, CreateHistory.blockOf(3));
    node.history.program(locator(1), historySeller.owner, "withdrawal", revocationMarker(historySeller, listing, Date.now()));
    node.history.create(historyListing("later"));
    node.history.transfers(60);
    await run();
    assert.deepEqual(listedIds(), ["later"], "the withdrawal and the new Listing are both read");
  });
}

for (const [name, prepare] of [
  ["an ordinary run", () => {}],
  ["a run that reads history again", () =>
    db.exec("UPDATE kv_state SET value_json = json_set(value_json, '$.readySchema', NULL) WHERE key = 'catalog-chain'")],
] as const) {
  test(`a position its block proves is kept when the scan sees less: ${name}`, async () => {
    await indexed();
    const block = store.loadScanState().chainBlock;
    prepare();
    // The node lists one transaction fewer for a moment and still has the saved block.
    node.history.historyReply = ({ start, limit }) => Response.json({ result: 200, response: node.history.rows
      .slice(0, start === "latest" ? 6 : Math.min(6, start)).reverse().slice(0, limit) });
    await run();
    assert.equal(store.loadScanState().lastSeenTxId, 5);
    assert.deepEqual(store.loadScanState().chainBlock, block);
    assert.deepEqual(listedIds(), ["old"]);
  });
}

// ── The first read after an upgrade ──

/** An index an earlier release saved, whose next run reads history once from its start. */
async function upgraded(): Promise<void> {
  await indexed();
  asSavedByAnEarlierRelease();
  node.history.create(historyListing("later"));
  node.history.transfers(2);
}
const previousListStands = async (before: ReturnType<typeof store.loadCatalog>) => {
  assert.deepEqual(store.loadCatalog(), before, "the previous list is public, unchanged and whole");
  const page = await shown();
  assert.match(page.page, LAST_UPDATED);
  assert.equal(page.green, false);
  assert.notEqual(page.state, "network-reset");
};

test("the first run after the upgrade reads history once from its start and records the block", async () => {
  await upgraded();
  await run();
  assert.equal(lastRunStart(), 0);
  assert.deepEqual(listedIds(), ["later", "old"]);
  assert.equal(store.loadScanState().schemaVersion, SCAN_STATE_SCHEMA_VERSION);
  assert.equal(store.loadScanState().chainBlock?.number, CreateHistory.blockOf(8));
  await run();
  assert.equal(lastRunStart(), 6, "the next run is an ordinary one");
});

test("the first read after the upgrade keeps the previous list until it completes", async () => {
  await upgraded();
  const before = store.loadCatalog();
  await previousListStands(before);
  await killAt((point) => { node.history.blockReplies.set(CreateHistory.blockOf(8), point); });
  await previousListStands(before);
  node.history.blockReplies.clear();
  node.history.blockReplies.set(CreateHistory.blockOf(8), () => new Response("", { status: 503 }));
  assert.match(await failedRun(), /block 1008 could not be read/);
  await previousListStands(before);
  node.history.blockReplies.clear();
  await run();
  assert.equal(lastRunStart(), 0, "the read starts again");
  assert.deepEqual(listedIds(), ["later", "old"]);
});

test("a tip far below the position during the first read after the upgrade is still a reset", async () => {
  await upgraded();
  process.env.DACS_SCAN_RESET_THRESHOLD = "3";
  store.saveScanState({ ...store.loadScanState(), lastChainTip: 1 });
  node.history = newNetwork("second", "first");
  node.history.create(historyListing("new"));
  let pages = 0;
  node.history.historyReply = () => ++pages > 1 ? new Response("", { status: 503 }) : undefined;
  await failedRun();
  assert.equal((await shown()).state, "network-reset");
  assert.deepEqual(listedIds(), []);
});

// ── History longer than DACS_SCAN_MAX_TXS ──

/** Pages of at most three rows: the scan looks at the limit between pages. */
const shortPages = ({ start, limit }: { start: number | "latest"; limit: number }) => Response.json({ result: 200, response:
  node.history.rows.slice(0, start === "latest" ? undefined : start).reverse().slice(0, Math.min(limit, 3)) });
const limitReason = "chain scan hit DACS_SCAN_MAX_TXS=5 before reaching its cursor; increase the limit so the catalog cannot skip history";
for (const [name, start, whileStopped] of [
  ["after the upgrade", async () => { await upgraded(); }, async () => {
    assert.deepEqual(listedIds(), ["old"], "the previous list stays public");
    assert.match((await shown()).page, LAST_UPDATED);
  }],
  ["after a reset", async () => {
    await indexed();
    node.history = newNetwork("second");
    for (const id of ["later", "old"]) node.history.create(historyListing(id));
    node.history.transfers(20);
  }, async () => {
    assert.deepEqual(listedIds(), [], "the list stays hidden");
    assert.equal((await shown()).page, "The network was reset. The index is being rebuilt.");
  }],
] as const) {
  test(`a history over the limit ${name} is read once the setting is raised`, async () => {
    await start();
    process.env.DACS_SCAN_MAX_TXS = "5";
    node.history.historyReply = shortPages;
    for (const attempt of ["first", "second"]) {
      assert.equal(await failedRun(), limitReason, attempt);
      await whileStopped();
      const status = await statusBody();
      assert.equal(status.indexer.lastRun.status, "failed");
      assert.equal(status.lastRunReason, limitReason, "the status gives the limit as the reason and names the setting");
    }
    process.env.DACS_SCAN_MAX_TXS = "250000";
    await run();
    assert.deepEqual(listedIds(), ["later", "old"]);
    assert.equal("lastRunReason" in await statusBody(), false);
  });
}

test("ordinary runs go on over the limit until one fails, and then a full read needs the larger setting", async () => {
  await indexed();
  process.env.DACS_SCAN_MAX_TXS = "5";
  node.history.historyReply = shortPages;
  for (const position of [7, 9, 11]) {
    node.history.transfers(2);
    await run();
    assert.equal(store.loadScanState().lastSeenTxId, position, "only new transactions count");
  }
  node.history.historyReply = ({ limit }) => limit === 1 ? undefined : new Response("", { status: 503 });
  assert.match(await failedRun(), /chain scan failed/);
  node.history.historyReply = shortPages;
  assert.equal(await failedRun(), limitReason);
  assert.deepEqual(listedIds(), ["old"]);
});

test("the status gives no reason for a failure other than the limit", async () => {
  await indexed();
  node.history.blockReplies.set(savedBlock, () => new Response("", { status: 503 }));
  await failedRun();
  assert.equal("lastRunReason" in await statusBody(), false);
});

// ── An empty page of transactions ──

const emptyPage = () => Response.json({ result: 200, response: [] });
for (const [name, start] of [
  ["an ordinary run", async () => { await indexed(); node.history.transfers(130); }],
  ["the first read after the upgrade", async () => { await upgraded(); node.history.transfers(130); }],
  ["the rebuild after a reset", async () => { await indexed(); node.history = newNetwork("second"); node.history.create(historyListing("new")); node.history.transfers(130); }],
] as const) for (const page of ["first", "later"] as const) {
  test(`an empty page before the start of history fails the run: ${page} page, ${name}`, async () => {
    await start();
    const stored = store.loadStoredCatalog();
    // The newest transaction is read first, with a limit of one.
    node.history.historyReply = ({ start: from, limit }) =>
      limit === 1 || (page === "later" && from === "latest") ? undefined : emptyPage();
    assert.match(await failedRun(), /empty page of transactions/);
    assert.deepEqual(store.loadStoredCatalog(), stored);
    assert.ok(["update-failed", "network-reset"].includes((await shown()).state));
    node.history.historyReply = undefined;
    await run();
    assert.deepEqual(listedIds(), name === "the first read after the upgrade" ? ["later", "old"]
      : [name === "an ordinary run" ? "old" : "new"]);
  });
}

test("an empty page without an independent empty tip is not a complete history", async () => {
  emptyIndex();
  node.history.historyReply = ({ limit }) => limit === 1 ? Response.json({ result: 200, response: null }) : undefined;
  assert.match(await failedRun(), /newest transaction|empty page/);
  assert.deepEqual(db.prepare("SELECT status FROM scan_runs").all(), [{ status: "failed" }]);
});

test("an empty chain finishes at block one, then discovers its first Listing", async () => {
  emptyIndex();
  assert.deepEqual(await run(), { sellers: 0, newTxs: 0, cursor: 0 });
  assert.equal(store.loadScanState().chainBlock?.number, 1);
  assert.equal(store.loadCatalogChain()?.readySchema, SCAN_STATE_SCHEMA_VERSION);
  assert.deepEqual(db.prepare("SELECT status FROM scan_runs").all(), [{ status: "complete" }]);
  assert.equal((await shown()).state, "in-sync");
  node.history.create(historyListing("first"));
  node.history.transfers(2);
  await run();
  assert.deepEqual(listedIds(), ["first"]);
  node.history.historyReply = emptyPage;
  assert.match(await failedRun(), /empty page/);
  assert.equal(store.loadScanState().lastSeenTxId, 1);
});

for (const writer of ["full scan", "index-now"]) {
  test(writer + " detects a reset after admission even when identity and tip stay fixed", async () => {
    await indexedRegistration();
    const before = store.loadStoredCatalog();
    let reads = 0;
    node.history.blockReplies.set(savedBlock, () => ++reads === 1
      ? node.history.confirmedBlock(5) : node.history.confirmedBlock(5, { hash: "f".repeat(64) }));
    if (writer === "full scan") assert.match(await failedRun(), /block .*another hash/);
    else assert.equal((await askIndexNow()).status, 409);
    assert.equal(reads, 2);
    assert.deepEqual(store.loadStoredCatalog(), before);
    assert.deepEqual(listedIds(), []);
    assert.equal((await shown()).state, "network-reset");
    assert.equal(store.loadScanState().lastSeenTxId, 0);
    assert.equal(store.loadCatalogChain()?.readySchema, null);
    node.history.blockReplies.clear();
    await run();
    assert.deepEqual(listedIds(), ["old"]);
  });
}
