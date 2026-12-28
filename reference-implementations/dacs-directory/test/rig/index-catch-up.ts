import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import "./mock-profile.js";
import { rigFacts } from "../fixtures/rig-facts.js";

process.env.DACS_SCAN_FINALITY_DEPTH = "2";
const { CreateHistory, historyListing, historySeller } = await import("../fixtures/rig-create-history.js");
const { kitSeller, locator, revocationMarker } = await import("../fixtures/kit-listing.js");
const { bindingFor } = await import("../fixtures/current-evidence.js");
const { deriveStorageAddress } = await import("../../src/catalog/chain.js");
const { contentHash } = await import("../../src/catalog/canonical.js");
const { MAX_RIG_CREATE_BLOCK_READS } = await import("../../src/catalog/scan.js");
const { reindexAll } = await import("../../src/catalog/reindexCore.js");
const store = await import("../../src/catalog/store.js");
const { GET: status } = await import("../../app/api/dacs/status/route.js");

const LIMIT = MAX_RIG_CREATE_BLOCK_READS;
const catchingUp = /still catching up/;
const db = new Database(join(process.env.DACS_DIRECTORY_DATA!, "directory.sqlite"));
let history: InstanceType<typeof CreateHistory>;
mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => history.fetch(input, init));

/** Start from an empty index on a chain with no transactions. */
function emptyRig(): void {
  history = new CreateHistory(deriveStorageAddress);
  delete process.env.DACS_SCAN_REPLAY_DEPTH;
  delete process.env.DACS_SCAN_MAX_TXS;
  store.resetCatalogChain(rigFacts.chainIdentity, true, null);
}

type Deployment = NonNullable<NonNullable<Parameters<typeof reindexAll>[0]>["nodeDeployment"]>;
const onChain = (chainIdentity: string): Deployment => async () => ({ ok: true, build: "fixture", chainIdentity, warning: null });
const run = (nodeDeployment = onChain(rigFacts.chainIdentity)) =>
  reindexAll({ nodeDeployment, log: () => {}, resolveIdentities: async () => ({}) });

/**
 * CREATE blocks read by the next run, whether it completes or throws `refusal`. The reads of the saved position
 * are left out: its own block at both gates, or block 1 last when no position was saved before.
 */
async function blocksRead(refusal?: RegExp, nodeDeployment?: Deployment): Promise<number[]> {
  const { rigCreateProgress, chainBlock } = store.loadScanState();
  const saved = rigCreateProgress?.block ?? chainBlock;
  history.blockReads = [];
  if (refusal) await assert.rejects(run(nodeDeployment), refusal);
  else await run(nodeDeployment);
  if (saved) {
    assert.equal(history.blockReads.shift(), saved.number, "the saved block is read again first");
    if (!refusal || store.loadScanState().rigCreateProgress) {
      assert.equal(history.blockReads.pop(), saved.number, "the saved block is rechecked before either save");
    }
  } else if (history.blockReads.at(-1) === 1) history.blockReads.pop();
  return history.blockReads;
}

/** Block numbers of transactions `first` to `last`. */
const blocks = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => CreateHistory.blockOf(first + index));
const provenCreates = () => Object.keys(store.loadScanState().rigListingCreates ?? {}).length;
const listedIds = () => store.loadCatalog().sellers.flatMap((seller) => seller.listings)
  .filter((listing) => listing.status === "active").map((listing) => listing.listingId);
const statusBody = async () => (await status(new NextRequest("http://127.0.0.1:8788/api/dacs/status"))).json();
const lastRunStatus = () => store.indexerDiagnostics().lastRun?.status;

test("two old CREATEs, 255 new CREATE blocks and two later transfers reach the tip in one run", async () => {
  emptyRig();
  history.creates(2);
  history.transfers(2);
  await run();
  assert.equal(store.loadScanState().lastSeenTxId, 2);
  history.creates(LIMIT - 2);
  history.create(historyListing("newest"));
  history.transfers(2);
  assert.deepEqual(await blocksRead(), blocks(5, LIMIT + 3), "only the new CREATE blocks are read");
  assert.equal(store.loadScanState().lastSeenTxId, LIMIT + 3);
  assert.equal(provenCreates(), LIMIT + 1);
  assert.deepEqual(listedIds(), ["newest"]);
});

test("a fresh index over more than 256 CREATE blocks reaches the tip in repeated runs", async () => {
  emptyRig();
  history.create(historyListing("oldest"));
  history.creates(LIMIT + 8);
  history.create(historyListing("newest"));
  history.transfers(2);
  let runs = 0;
  while (store.loadScanState().lastSeenTxId === 0 && runs < 5) {
    runs++;
    await run().catch(() => {});
  }
  assert.equal(store.loadScanState().lastSeenTxId, LIMIT + 10);
  assert.equal(runs, 2);
  assert.deepEqual(history.blockReads, [...blocks(1, LIMIT), 1, CreateHistory.blockOf(LIMIT), ...blocks(LIMIT + 1, LIMIT + 10), CreateHistory.blockOf(LIMIT)],
    "the second run reads the block of the saved check again and continues from there");
  assert.equal(provenCreates(), LIMIT + 10);
  assert.deepEqual(listedIds().sort(), ["newest", "oldest"]);
});

test("an index over more than 512 CREATE blocks continues from every saved check", async () => {
  emptyRig();
  history.creates(2 * LIMIT + 5);
  history.transfers(2);
  assert.deepEqual(await blocksRead(catchingUp), blocks(1, LIMIT));
  assert.equal(history.storageReads, 0, "a run that publishes nothing reads no storage programs");
  assert.deepEqual(await blocksRead(catchingUp), blocks(LIMIT + 1, 2 * LIMIT));
  assert.deepEqual(await blocksRead(), blocks(2 * LIMIT + 1, 2 * LIMIT + 5));
  assert.equal(provenCreates(), 2 * LIMIT + 5);
});

for (const [size, depth] of [["small", "2"], ["large", "100000"]]) {
  test(`a ${size} overlap leaves the whole limit to new CREATEs and keeps the earlier ones`, async () => {
    emptyRig();
    process.env.DACS_SCAN_REPLAY_DEPTH = depth;
    history.creates(LIMIT + 10);
    history.transfers(2);
    await assert.rejects(run(), catchingUp);
    await run();
    const first = history.rows.length + 1;
    history.creates(LIMIT + 1);
    history.transfers(2);
    assert.deepEqual(await blocksRead(catchingUp), blocks(first, first + LIMIT - 1));
    assert.deepEqual(await blocksRead(), blocks(first + LIMIT, first + LIMIT));
    assert.equal(store.loadScanState().lastSeenTxId, first + LIMIT);
    assert.equal(provenCreates(), 2 * LIMIT + 11);
  });
}

test("an unreadable block stops the run with its reason, and the next run continues there", async () => {
  emptyRig();
  history.creates(20);
  history.transfers(2);
  const unreadable = CreateHistory.blockOf(10);
  history.blockReplies.set(unreadable, () => new Response("unavailable", { status: 503 }));
  assert.deepEqual(await blocksRead(/block 1010 could not be read: .*503/), blocks(1, 10));
  assert.equal(store.loadScanState().rigCreateProgress?.throughTxId, 9, "the check stops before the unread CREATE");
  assert.deepEqual(await blocksRead(/block 1010 could not be read/), [unreadable]);
  assert.equal(store.loadScanState().rigCreateProgress?.throughTxId, 9);
  assert.equal(provenCreates(), 0);
  history.blockReplies.clear();
  assert.deepEqual(await blocksRead(), blocks(10, 20));
  assert.equal(provenCreates(), 20);
});

test("nothing past the saved check is published, and the later run picks all of it up", async () => {
  emptyRig();
  const withdrawn = historyListing("withdrawn");
  const hash = contentHash(withdrawn);
  history.create(withdrawn);
  history.creates(LIMIT);
  history.create(historyListing("late"));
  const buyer = kitSeller(22);
  history.program(locator(1), historySeller.owner, "withdrawal", revocationMarker(historySeller, withdrawn, Date.now()));
  history.program(locator(2), buyer.owner, "dacs5:bundle:late-job", { jobId: "late-job" });
  history.program(locator(3), buyer.owner, "binding", await bindingFor("late-job", "buyer", locator(2), { jobId: "late-job" }, 0));
  history.transfers(2);

  await assert.rejects(run(), catchingUp);
  const partial = store.loadScanState();
  assert.deepEqual(store.loadCatalog().sellers, []);
  assert.equal(partial.lastSeenTxId, 0);
  for (const found of [partial.listings, partial.deals, partial.programs, partial.bundleBindings]) assert.deepEqual({ ...found }, {});
  assert.equal(partial.rigListingCreates, undefined);
  assert.equal(store.hasPendingRevocationCandidates(hash), false);

  await run();
  const complete = store.loadScanState();
  assert.ok(listedIds().includes("late"));
  assert.ok(!listedIds().includes("withdrawn"), "the withdrawal behind the saved check is applied");
  assert.deepEqual(Object.values(complete.deals).map((deal) => deal.jobId), ["late-job"]);
  assert.equal(complete.bundleBindings["late-job"].length, 1);
});

test("a CREATE its block omits stays refused through a partial run and the runs after it", async () => {
  emptyRig();
  const { address } = history.create(historyListing("omitted"));
  history.creates(LIMIT);
  history.transfers(2);
  history.blockReplies.set(CreateHistory.blockOf(1), () => history.confirmedBlock(1, { content: { timestamp: 1, ordered_transactions: [] } }));
  await assert.rejects(run(), catchingUp);
  assert.deepEqual(await blocksRead(), [CreateHistory.blockOf(1), CreateHistory.blockOf(LIMIT + 1)],
    "the unconfirmed CREATE is read again before the new one");
  assert.equal(store.loadScanState().rigListingCreates?.[address], undefined);
  assert.ok(!listedIds().includes("omitted"));
});

test("a CREATE whose block was not confirmed yet is admitted by a later run inside the overlap", async () => {
  emptyRig();
  history.create(historyListing("early"));
  history.transfers(3);
  history.blockReplies.set(CreateHistory.blockOf(1), () => history.confirmedBlock(1, { status: "pending" }));
  await run();
  assert.deepEqual(listedIds(), []);
  history.blockReplies.clear();
  await run();
  assert.deepEqual(listedIds(), ["early"]);
});

test("unconfirmed CREATEs get their second look before new ones and stay owed across a partial save", async () => {
  emptyRig();
  history.creates(2);
  history.transfers(3);
  for (const id of [1, 2]) history.blockReplies.set(CreateHistory.blockOf(id), () => history.confirmedBlock(id, { status: "pending" }));
  await run();
  history.creates(LIMIT);
  history.transfers(2);
  assert.deepEqual(await blocksRead(catchingUp), [...blocks(1, 2), ...blocks(6, LIMIT + 3)]);
  assert.deepEqual(await blocksRead(), [...blocks(1, 2), ...blocks(LIMIT + 4, LIMIT + 5)]);
  assert.deepEqual(store.loadScanState().rigCreatesOwed?.map(({ txId }) => txId), [1, 2]);
});

test("a failed second look at an unconfirmed CREATE stops the run before the new ones and stays owed", async () => {
  emptyRig();
  history.creates(1);
  history.transfers(3);
  const [first] = blocks(1, 1);
  history.blockReplies.set(first, () => history.confirmedBlock(1, { status: "pending" }));
  await run();
  history.creates(5);
  history.transfers(2);
  history.blockReplies.set(first, () => new Response("unavailable", { status: 503 }));
  assert.deepEqual(await blocksRead(/block 1001 could not be read/), [first]);
  assert.equal(store.loadScanState().rigCreateProgress?.throughTxId, 2);
  history.blockReplies.clear();
  assert.deepEqual(await blocksRead(), [first, ...blocks(5, 9)]);
  assert.equal(provenCreates(), 6);
});

test("the status says the index is catching up and never calls a partial run a full scan", async () => {
  emptyRig();
  history.create(historyListing("published"));
  history.transfers(2);
  await run();
  const before = await statusBody();
  assert.equal("catchingUp" in before, false);
  const published = store.loadStoredCatalog();
  history.creates(LIMIT + 1);
  history.transfers(2);

  await assert.rejects(run(), catchingUp);
  const partial = await statusBody();
  assert.deepEqual(partial.catchingUp, { checkedThroughTx: LIMIT + 3 });
  assert.equal(partial.syncedToTx, 1);
  assert.equal(partial.indexer.lastRun.status, "failed");
  assert.equal(partial.indexer.lastRun.to_tx, 1);
  assert.deepEqual(partial.scanProgress, before.scanProgress);
  assert.deepEqual(store.loadStoredCatalog(), published, "the earlier catalog is still served");

  await run();
  const complete = await statusBody();
  assert.equal("catchingUp" in complete, false);
  assert.equal(complete.syncedToTx, LIMIT + 4);
  assert.equal(complete.indexer.lastRun.status, "complete");
});

test("a failed run at the tip does not make the replay read checked blocks again", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  await assert.rejects(run(), catchingUp);
  await run();
  history.historyReply = () => new Response("unavailable", { status: 503 });
  await assert.rejects(run(), /chain scan failed/);
  history.historyReply = undefined;
  assert.deepEqual(await blocksRead(), []);
  assert.equal(provenCreates(), LIMIT + 10);
});

test("a walk cut short by DACS_SCAN_MAX_TXS saves no CREATE checks", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  process.env.DACS_SCAN_MAX_TXS = "100";
  assert.deepEqual(await blocksRead(/DACS_SCAN_MAX_TXS=100/), []);
  assert.equal(store.loadScanState().rigCreateProgress, undefined);
});

test("saved checks above the node's tip are not used", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  await assert.rejects(run(), catchingUp);
  history = new CreateHistory(deriveStorageAddress);
  history.creates(5);
  history.transfers(2);
  await run();
  assert.deepEqual(history.blockReads, [...blocks(1, 5), 1], "the shorter history is checked from its start");
});

test("saved checks without a recorded chain are not used", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  await assert.rejects(run(), catchingUp);
  db.exec("DELETE FROM kv_state WHERE key = 'catalog-chain'");
  assert.deepEqual(await blocksRead(catchingUp), blocks(1, LIMIT));
  assert.deepEqual(await blocksRead(), blocks(LIMIT + 1, LIMIT + 10));
});

/** Run until `point` is reached and leave the run there for good, as a killed process would. */
async function killAt(arm: (point: () => Promise<never>) => Deployment | undefined): Promise<void> {
  await new Promise<void>((reached, failed) => {
    const nodeDeployment = arm(() => { reached(); return new Promise<never>(() => {}); });
    run(nodeDeployment).then(() => failed(new Error("the run finished before the crash point")), failed);
  });
}

test("a crash before the partial save repeats that run's checks and skips nothing", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  let deploymentReads = 0;
  // The third deployment read is the chain check just before the save.
  await killAt((point) => () => ++deploymentReads === 3 ? point() : onChain(rigFacts.chainIdentity)());
  assert.equal(store.loadScanState().rigCreateProgress, undefined);
  assert.deepEqual(await blocksRead(catchingUp), blocks(1, LIMIT));
  assert.deepEqual(await blocksRead(), blocks(LIMIT + 1, LIMIT + 10));
  assert.equal(provenCreates(), LIMIT + 10);
});

test("a crash right after the partial save continues from it", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  db.exec("CREATE TRIGGER stop_before_run_row BEFORE UPDATE ON scan_runs BEGIN SELECT RAISE(ABORT, 'stopped'); END");
  try { await assert.rejects(run(), /stopped/); } finally { db.exec("DROP TRIGGER stop_before_run_row"); }
  assert.equal(lastRunStatus(), "running", "the run never recorded its end");
  assert.deepEqual(await blocksRead(), blocks(LIMIT + 1, LIMIT + 10));
  assert.equal(provenCreates(), LIMIT + 10);
});

test("a run that dies while continuing keeps the earlier saved check", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  await assert.rejects(run(), catchingUp);
  await killAt((point) => { history.blockReplies.set(CreateHistory.blockOf(LIMIT + 5), point); return undefined; });
  history.blockReplies.clear();
  assert.deepEqual(await blocksRead(), blocks(LIMIT + 1, LIMIT + 10));
  assert.equal(provenCreates(), LIMIT + 10);
});

test("a chain change before the partial save saves nothing", async () => {
  emptyRig();
  history.creates(LIMIT + 10);
  history.transfers(2);
  let deploymentReads = 0;
  await blocksRead(/the served chain changed during the pass/,
    () => onChain(++deploymentReads === 3 ? "f".repeat(64) : rigFacts.chainIdentity)());
  assert.equal(store.loadScanState().rigCreateProgress, undefined);
});
