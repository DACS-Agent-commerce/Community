/** Network resets both modes must notice through the saved block, whatever their start gate can see. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ReindexOptions } from "../../src/catalog/reindexCore.js";
import { emptyIndex, failedRun, killAt, LAST_UPDATED, lastRunStart, listedIds, newNetwork, node, run, shown, shownDuringRun,
  store } from "./indexed-network.js";
import { CreateHistory, historyListing } from "./rig-create-history.js";

const RESET = { state: "network-reset", page: "The network was reset. The index is being rebuilt.", green: false };
/** After a complete run: the two newest transactions have not settled yet. */
const REBUILT = { state: "behind", page: "2 txs behind chain", green: false };
const noSuchBlock = () => Response.json({ result: 200, response: null });

/** An index whose public list holds "old", and whose saved position is transaction 5 of 7. */
async function indexedOldNetwork(options: ReindexOptions): Promise<void> {
  emptyIndex();
  node.history.create(historyListing("old"));
  node.history.transfers(6);
  await run(options);
  assert.deepEqual(listedIds(), ["old"]);
  assert.equal(store.loadScanState().lastSeenTxId, 5);
}

/**
 * The network after a reset or a restore: "new" sits below the old position, at another address than "old",
 * and `later` transactions follow it.
 */
function replaceNetwork(firstBlock: string, later: number): void {
  node.history = newNetwork("second", firstBlock);
  node.history.transfers(1);
  node.history.create(historyListing("new"));
  node.history.transfers(later);
}

export function resetScenarios(options: ReindexOptions = {}): void {
  test("a run saves the block its position rests on and the hash of block 1 with the position", async () => {
    await indexedOldNetwork(options);
    assert.deepEqual(store.loadScanState().chainBlock, { number: CreateHistory.blockOf(5),
      hash: node.history.blockHash(CreateHistory.blockOf(5)), firstHash: node.history.blockHash(1) });
  });

  for (const [name, firstBlock] of [["a new network", "second"], ["a network restored from an older copy", "first"]]) {
    test(`${name} already past the old position is a reset, and only its own Listings appear`, async () => {
      await indexedOldNetwork(options);
      replaceNetwork(firstBlock, 20);
      const log: string[] = [];
      assert.deepEqual(await shownDuringRun({ ...options, log: (line) => log.push(line) }), { listed: [], ...RESET });
      assert.match(log.join("\n"), /block 1005 has another hash/);
      assert.equal(lastRunStart(), 0, "history is read again from its start");
      assert.deepEqual(listedIds(), ["new"], "a Listing below the old position appears and no old one stays");
      assert.deepEqual(await shown(), REBUILT);
    });
  }

  test("a missing saved block with another block 1 is a reset", async () => {
    await indexedOldNetwork(options);
    replaceNetwork("second", 2);
    assert.deepEqual(await shownDuringRun(options), { listed: [], ...RESET });
    assert.deepEqual(listedIds(), ["new"]);
    assert.deepEqual(await shown(), REBUILT);
  });

  test("a missing saved block with a newer transaction is a reset", async () => {
    await indexedOldNetwork(options);
    replaceNetwork("first", 20);
    node.history.blockReplies.set(CreateHistory.blockOf(5), noSuchBlock);
    await run(options);
    assert.deepEqual(listedIds(), ["new"]);
  });

  test("a node that is only behind fails the run, clears nothing, and the caught-up node gets an ordinary run", async () => {
    await indexedOldNetwork(options);
    const full = node.history;
    node.history = newNetwork("first");
    node.history.create(historyListing("old"));
    node.history.transfers(2);
    const before = { catalog: store.loadStoredCatalog(), position: store.loadScanState().lastSeenTxId };
    assert.match(await failedRun(options), /the node has no block 1005, and it may only be behind/);
    assert.deepEqual({ catalog: store.loadStoredCatalog(), position: store.loadScanState().lastSeenTxId }, before);
    assert.deepEqual(listedIds(), ["old"]);
    const { state, page, green } = await shown();
    assert.deepEqual({ state, green }, { state: "update-failed", green: false });
    assert.match(page, LAST_UPDATED);
    node.history = full;
    node.history.transfers(4);
    await run(options);
    assert.equal(lastRunStart(), 3, "only the new transactions and the usual overlap are read");
    assert.deepEqual(listedIds(), ["old"]);
  });

  test("a crash after the reset was saved keeps the list hidden until a run completes", async () => {
    await indexedOldNetwork(options);
    replaceNetwork("first", 20);
    await killAt((point) => {
      // The first page read is the newest transaction; the second belongs to the rebuild.
      let pages = 0;
      node.history.historyReply = () => ++pages > 1 ? point() : undefined;
      return options;
    });
    node.history.historyReply = undefined;
    assert.deepEqual(listedIds(), []);
    assert.deepEqual(store.loadStoredCatalog().sellers.flatMap((seller) => seller.listings).map((listing) => listing.listingId), ["old"],
      "writers still have the stored catalogue");
    assert.deepEqual(await shown(), RESET);
    await run(options);
    assert.deepEqual(listedIds(), ["new"]);
    assert.deepEqual(await shown(), REBUILT);
  });
}
