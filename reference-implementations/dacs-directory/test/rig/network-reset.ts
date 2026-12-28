/** Resets, restores and saved CREATE checks in the private test mode. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import "./mock-profile.js";

process.env.DACS_SCAN_FINALITY_DEPTH = "2";
const { db, emptyIndex, failedRun, killAt, LAST_UPDATED, listedIds, newNetwork, node, run: anyRun, shown, standInGate, store } =
  await import("../fixtures/indexed-network.js");
const { CreateHistory, historyListing } = await import("../fixtures/rig-create-history.js");
const { resetScenarios } = await import("../fixtures/reset-scenarios.js");
const { MAX_RIG_CREATE_BLOCK_READS: LIMIT } = await import("../../src/catalog/scan.js");

// The rig's own gate needs the signed profile's blocks. A stand-in leaves the noticing to the saved block.
const options = { nodeDeployment: standInGate };
const catchingUp = /still catching up/;
const blockOf = CreateHistory.blockOf;
const blocks = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => blockOf(first + index));
const unlisted = (id: number) => () =>
  node.history.confirmedBlock(id, { content: { timestamp: 1, ordered_transactions: [] } });
/** The blocks the next run reads. */
async function blocksRead(refusal?: RegExp): Promise<number[]> {
  node.history.blockReads = [];
  if (refusal) assert.match(await failedRun(options), refusal);
  else await anyRun(options);
  return node.history.blockReads;
}
const progress = () => store.loadScanState().rigCreateProgress;

beforeEach(() => emptyIndex());
resetScenarios(options);

test("an ordinary rig reset is refused by the gate and leaves the stored list", async () => {
  node.history.create(historyListing("old"));
  node.history.transfers(2);
  await anyRun(options);
  const refused = await failedRun({ nodeDeployment: async () => { throw new Error("Demos node does not serve the rig chain"); } });
  assert.match(refused, /GENESIS_UNREADABLE: Demos node does not serve the rig chain/);
  assert.deepEqual(listedIds(), ["old"]);
  const page = await shown();
  assert.equal(page.state, "update-failed");
  assert.match(page.page, LAST_UPDATED);
});

test("saved progress is not used after a reset: every CREATE of the new history has its block read", async () => {
  node.history.create(historyListing("reset-target"));
  node.history.creates(LIMIT);
  node.history.transfers(2);
  assert.match(await failedRun(options), catchingUp);
  assert.equal(progress()?.throughTxId, LIMIT);

  node.history = newNetwork("second");
  node.history.create(historyListing("reset-target"));
  node.history.creates(LIMIT);
  node.history.transfers(2);
  node.history.blockReplies.set(blockOf(1), unlisted(1));
  assert.ok((await blocksRead(catchingUp)).includes(blockOf(1)), "the CREATE's new block is read");
  await anyRun(options);
  assert.deepEqual(listedIds(), [], "a CREATE its new block does not list is not published");
});

test("a rebuild that needs several runs shows nothing until the last one", async () => {
  node.history.create(historyListing("old"));
  node.history.transfers(2);
  await anyRun(options);
  node.history = newNetwork("second");
  node.history.create(historyListing("new"));
  node.history.creates(2 * LIMIT);
  node.history.transfers(2);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.match(await failedRun(options), catchingUp);
    assert.deepEqual(listedIds(), []);
    assert.equal((await shown()).page, "The network was reset. The index is being rebuilt.");
  }
  await anyRun(options);
  assert.deepEqual(listedIds(), ["new"]);
});

/** Progress saved through transaction 256 of a history that is not published yet. */
async function partial(): Promise<void> {
  node.history.create(historyListing("first"));
  node.history.creates(LIMIT);
  node.history.transfers(2);
  assert.match(await failedRun(options), catchingUp);
}
/** Runs until one completes; every CREATE up to `last` must then have had its block read. */
async function everyBlockRead(last: number): Promise<void> {
  const read = new Set<number>();
  for (let attempt = 0; attempt < 5; attempt++) {
    node.history.blockReads = [];
    const completed = await anyRun(options).then(() => true, () => false);
    for (const number of node.history.blockReads) read.add(number);
    if (completed) break;
  }
  assert.equal(store.indexerDiagnostics().lastRun?.status, "complete");
  assert.deepEqual(blocks(1, last).filter((number) => !read.has(number)), []);
}
/** A restored network with `creates` CREATEs. */
function restored(creates: number): void {
  node.history = newNetwork("second", "first");
  node.history.create(historyListing("restored"));
  node.history.creates(creates - 1);
  node.history.transfers(2);
}

test("progress above the tip is deleted from the saved state, also when that run fails and the network grows past it", async () => {
  await partial();
  restored(5);
  // The run fails on its first full page, before it could save checks of its own.
  node.history.historyReply = ({ limit }) => limit === 1 ? undefined : new Response("", { status: 503 });
  await failedRun(options);
  assert.equal(progress(), undefined);
  node.history.historyReply = undefined;
  const grown = node.history;
  grown.creates(LIMIT);
  grown.transfers(2);
  const last = grown.rows.length - 2;
  await everyBlockRead(5);
  assert.equal(store.loadScanState().lastSeenTxId, last);
  assert.deepEqual(listedIds(), ["restored"]);
});

test("a node that is behind the published position leaves the saved progress in place", async () => {
  node.history.create(historyListing("published"));
  node.history.transfers(4);
  await anyRun(options);
  const full = node.history;
  full.creates(LIMIT + 1);
  full.transfers(2);
  assert.match(await failedRun(options), catchingUp);
  const saved = progress();
  node.history = newNetwork("first");
  node.history.create(historyListing("published"));
  node.history.transfers(1);
  assert.match(await failedRun(options), /it may only be behind/);
  assert.deepEqual(progress(), saved);
  node.history = full;
  assert.deepEqual(await blocksRead(), [blockOf(LIMIT + 5), blockOf(LIMIT + 6), blockOf(LIMIT + 5)],
    "the caught-up node checks the saved block before continuing and again before publishing");
});

test("progress is not used in a run that could not read the newest transaction", async () => {
  await partial();
  const unreadableTip = () => {
    node.history.historyReply = ({ limit }) => limit === 1 ? new Response("", { status: 503 }) : undefined;
  };
  unreadableTip();
  assert.ok((await blocksRead(catchingUp)).includes(blockOf(1)), "the checks start again on the unchanged network");
  restored(LIMIT + 5);
  unreadableTip();
  await failedRun(options);
  node.history.historyReply = undefined;
  await everyBlockRead(0);
  assert.deepEqual(listedIds(), ["restored"]);
});

test("progress an earlier release saved without its block is not used", async () => {
  await partial();
  db.exec("UPDATE kv_state SET value_json = json_remove(value_json, '$.rigCreateProgress.block') WHERE key = 'scan-state'");
  assert.ok((await blocksRead(catchingUp)).includes(blockOf(1)), "the checks start again");
});

test("progress is not used on a restored network that is already past it", async () => {
  await partial();
  restored(LIMIT + 20);
  await everyBlockRead(LIMIT + 20);
  assert.deepEqual(listedIds(), ["restored"]);
});

test("a killed run on a restored network leaves no progress of the old one", async () => {
  await partial();
  restored(LIMIT + 20);
  await killAt((point) => { node.history.blockReplies.set(blockOf(3), point); return options; });
  assert.equal(progress(), undefined);
  node.history.blockReplies.clear();
  await everyBlockRead(LIMIT + 20);
});

// ── The second look at a CREATE its block did not list ──

test("a CREATE its block did not list at first gets its second look before any new CREATE", async () => {
  node.history.create(historyListing("late-confirmed"));
  node.history.creates(LIMIT);
  node.history.transfers(2);
  node.history.blockReplies.set(blockOf(1), unlisted(1));
  assert.match(await failedRun(options), catchingUp);
  assert.equal(progress()?.throughTxId, LIMIT);

  node.history.blockReplies.clear();
  node.history.creates(LIMIT - 1);
  node.history.transfers(2);
  const [saved, ...second] = await blocksRead(catchingUp);
  assert.equal(saved, blockOf(LIMIT), "the saved block comes first");
  assert.equal(second[0], blockOf(1), "then the CREATE that is owed a second look");
  assert.deepEqual(listedIds(), [], "a run that is still catching up publishes nothing");
  await anyRun(options);
  assert.deepEqual(listedIds(), ["late-confirmed"]);
});

test("a CREATE omitted twice stays held outside the overlap until confirmed", async () => {
  const { address } = node.history.create(historyListing("late"));
  node.history.creates(4);
  node.history.transfers(2);
  node.history.blockReplies.set(blockOf(1), unlisted(1));
  await anyRun(options);
  assert.ok((await blocksRead()).includes(blockOf(1)), "the second look");
  assert.deepEqual(listedIds(), []);
  assert.equal(store.loadScanState().rigListingCreates?.[address], undefined);
  assert.match((await shown()).page, /1 Listing CREATE .*held/);
  node.history.blockReplies.clear();
  assert.ok((await blocksRead()).includes(blockOf(1)), "the third look must reach behind the overlap");
  assert.deepEqual(listedIds(), ["late"]);
  assert.ok(store.loadScanState().rigListingCreates?.[address]);
  assert.deepEqual(store.loadScanState().rigCreatesOwed, []);
  assert.doesNotMatch((await shown()).page, /Listing CREATE .*held/);
  assert.ok(!(await blocksRead()).includes(blockOf(1)), "nothing more is owed after inclusion");
});

test("a CREATE whose block the node does not have stops the run and is not settled", async () => {
  node.history.create(historyListing("held"));
  node.history.transfers(2);
  node.history.blockReplies.set(blockOf(1), () => Response.json({ result: 200, response: null }));
  assert.match(await failedRun(options), /block 1001 could not be read/);
  node.history.blockReplies.clear();
  await anyRun(options);
  assert.deepEqual(listedIds(), ["held"]);
});

test("300 CREATEs never listed and 300 good ones reach the tip in four runs", async () => {
  node.history.creates(300);
  for (let id = 1; id <= 300; id++) node.history.blockReplies.set(blockOf(id), unlisted(id));
  node.history.creates(299);
  node.history.create(historyListing("last"));
  node.history.transfers(2);
  let runs = 1;
  // Persistent omissions must leave room for new checks within the same four passes.
  while (runs < 10 && await anyRun(options).then(() => false, () => true)) runs++;
  assert.equal(runs, 4);
  assert.equal(store.loadScanState().lastSeenTxId, 600);
  assert.equal(Object.keys(store.loadScanState().rigListingCreates ?? {}).length, 300);
  assert.deepEqual(listedIds(), ["last"]);
  assert.equal(store.loadScanState().rigCreatesOwed?.length, 300);
  node.history.blockReplies.delete(blockOf(300));
  for (let pass = 0; pass < 10 && store.loadScanState().rigCreatesOwed?.length === 300; pass++) {
    const reads = await blocksRead();
    assert.ok(reads.length <= 32 + 2, "bounded retry batch plus the two saved block checks");
  }
  assert.equal(store.loadScanState().rigCreatesOwed?.length, 299, "even the last omission gets another turn");
});

test("a reset during catch-up saves no provisional CREATE checks", async () => {
  node.history.creates(2 * LIMIT + 1);
  node.history.transfers(2);
  assert.match(await failedRun(options), catchingUp);
  const saved = blockOf(LIMIT);
  let reads = 0;
  node.history.blockReplies.set(saved, () => ++reads === 1
    ? node.history.confirmedBlock(LIMIT) : node.history.confirmedBlock(LIMIT, { hash: "f".repeat(64) }));
  assert.match(await failedRun(options), /another hash/);
  assert.equal(progress(), undefined);
  assert.deepEqual(listedIds(), []);
  assert.equal((await shown()).state, "network-reset");
});

test("a restore above a partial upgrade replay is noticed at the published block", async () => {
  node.history.creates(LIMIT + 10);
  node.history.create(historyListing("replaced"));
  node.history.transfers(2);
  assert.match(await failedRun(options), catchingUp);
  await anyRun(options);
  assert.deepEqual(listedIds(), ["replaced"]);
  const published = store.loadScanState().chainBlock!.number;
  db.exec("UPDATE kv_state SET value_json = json_remove(value_json, '$.rigCreateRetries') WHERE key = 'scan-state'");
  assert.match(await failedRun(options), catchingUp);
  assert.equal(progress()?.block.number, blockOf(LIMIT), "the upgrade replay stopped below the published block");
  assert.ok(published > blockOf(LIMIT));
  assert.equal(store.loadScanState().chainBlock?.number, published);

  // The block of the partial checks, block 1 and the newest transaction stay the same.
  node.history.blockReplies.set(published, () =>
    node.history.confirmedBlock(published - blockOf(0), { hash: "f".repeat(64) }));
  assert.match(await failedRun(options), catchingUp, "the checks start again");
  assert.deepEqual(listedIds(), []);
  assert.equal((await shown()).state, "network-reset");
  await anyRun(options);
  assert.equal(store.loadScanState().chainBlock?.hash, "f".repeat(64));
});

test("a rig index from before persistent retries recovers a forgotten CREATE once", async () => {
  node.history.create(historyListing("forgotten"));
  node.history.creates(4);
  node.history.transfers(2);
  node.history.blockReplies.set(blockOf(1), unlisted(1));
  await anyRun(options);
  db.exec("UPDATE kv_state SET value_json = json_remove(value_json, '$.rigCreatesOwed', '$.rigCreateRetries') WHERE key = 'scan-state'");
  node.history.blockReplies.clear();
  assert.ok((await blocksRead()).includes(blockOf(1)));
  assert.deepEqual(listedIds(), ["forgotten"]);
  assert.ok(!(await blocksRead()).includes(blockOf(1)));
});
