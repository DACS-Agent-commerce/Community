import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";

process.env.DACS_DIRECTORY_DATA = mkdtempSync(join(tmpdir(), "directory-rig-history-on-testnet-"));
process.env.DEMOS_RPC = "https://node.test";
process.env.DACS_SCAN_FINALITY_DEPTH = "2";
const { CreateHistory } = await import("./fixtures/rig-create-history.js");
const { deriveStorageAddress } = await import("../src/catalog/chain.js");
const { MAX_RIG_CREATE_BLOCK_READS } = await import("../src/catalog/scan.js");
const { reindexAll } = await import("../src/catalog/reindexCore.js");
const { loadScanState } = await import("../src/catalog/store.js");
const { PINNED_DEMOS_CHAIN_IDENTITY } = await import("../src/catalog/nodeDeployment.js");
const { GET } = await import("../app/api/dacs/status/route.js");

test("testnet indexes a history over the rig limit in one run, reads no CREATE block and saves no rig progress", async (t) => {
  const history = new CreateHistory(deriveStorageAddress);
  t.mock.method(globalThis, "fetch", history.fetch);
  const creates = MAX_RIG_CREATE_BLOCK_READS + 10;
  history.creates(creates);
  history.transfers(2);
  await reindexAll({ log: () => {}, resolveIdentities: async () => ({}),
    nodeDeployment: async () => ({ ok: true, build: "fixture", chainIdentity: PINNED_DEMOS_CHAIN_IDENTITY, warning: null }) });

  const state = loadScanState();
  assert.equal(state.lastSeenTxId, creates);
  assert.equal(Object.keys(state.listings).length, creates);
  assert.deepEqual(history.blockReads, [1, state.chainBlock?.number], "only the two blocks saved with the position");
  assert.equal("rigListingCreates" in state, false);
  assert.equal("rigCreateProgress" in state, false);
  const status = await (await GET(new NextRequest("https://directory.test/api/dacs/status"))).json();
  assert.equal(status.syncedToTx, creates);
  assert.equal(status.indexer.lastRun.status, "complete");
  assert.equal("catchingUp" in status, false);
});
