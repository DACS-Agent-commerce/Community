import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dataDirectory = mkdtempSync(join(tmpdir(), "dacs-directory-sr2-"));
const locator = `stor-${"a".repeat(40)}`;
const writeHash = "b".repeat(64);
const failedHash = "c".repeat(64);
const unrelatedHash = "d".repeat(64);
const bundle = {
  bundleVersion: "1",
  jobId: "job-sr2-test",
  parties: [],
  anchoredByRole: "buyer",
};
const writeContent = JSON.stringify({
  type: "storageProgram",
  to: locator,
  data: ["storageProgram", {
    operation: "WRITE_STORAGE",
    storageAddress: locator,
    data: bundle,
  }],
});
const transactions = [
  { id: 10, status: "confirmed", type: "transfer", hash: "e".repeat(64), blockNumber: 31, to: "0x1", content: "{}" },
  // This is the only content-producing transaction and the only valid anchor.
  { id: 8, status: "confirmed", type: "storageProgram", hash: writeHash, blockNumber: 30,
    to: locator, timestamp: 9, content: writeContent },
  // Earlier producer timestamps and mere references must not win.
  { id: 7, status: "failed", type: "storageProgram", hash: failedHash, blockNumber: 20,
    to: locator, timestamp: 1, content: writeContent },
  { id: 6, status: "confirmed", type: "transfer", hash: unrelatedHash, blockNumber: 19,
    to: "0x2", timestamp: 2, content: JSON.stringify({ memo: locator }) },
  { id: 1, status: "confirmed", type: "transfer", hash: "f".repeat(64), blockNumber: 1, to: "0x3", content: "{}" },
];

let blockReads = 0;
let emptyPages = false;
let rowsPerPage = 100;
/** The transaction page start or the block number that gets no answer before the caller's deadline. */
let silent: number | undefined;
const noAnswer = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
  // The deadline's own timer does not keep the process alive.
  const alive = setInterval(() => {}, 1_000);
  signal.addEventListener("abort", () => { clearInterval(alive); reject(signal.reason); });
});
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (!init?.body && new URL(String(input)).pathname === `/storage-program/${locator}`) {
    return Response.json({ success: true, owner: `0x${"1".repeat(64)}`, programName: "dacs5:bundle:job-sr2-test", data: bundle });
  }
  const call = JSON.parse(String(init?.body)).params?.[0];
  if (silent !== undefined && silent === (call?.data?.start ?? call?.data?.blockNumber)) return noAnswer(init!.signal!);
  if (call?.message === "getTransactions") {
    const start = call.data?.start;
    const limit = Math.min(rowsPerPage, call.data?.limit ?? 100);
    const page = emptyPages ? [] : transactions.filter((tx) => start === "latest" || tx.id <= start).slice(0, limit);
    return Response.json({ result: 200, response: page });
  }
  if (call?.message === "getBlockByNumber" && call.data?.blockNumber === 30) {
    blockReads += 1;
    return Response.json({ result: 200, response: { id: 31, number: 30, status: "confirmed", hash: "9".repeat(64),
      content: { timestamp: 1_785_920_618, ordered_transactions: [writeHash] } } });
  }
  return Response.json({ result: 200, response: null });
};

// Import isolation is security-significant: the store opens SQLite at import.
process.env.DACS_DIRECTORY_DATA = dataDirectory;
process.env.DEMOS_RPC = "https://rpc.example";
process.env.DACS_SCAN_FINALITY_DEPTH = "0";

const { contentHash } = await import("@kynesyslabs/dacs/canonical");
const { scanChain, scanConsensusAnchorBackfill } = await import("../src/catalog/scan.js");
const store = await import("../src/catalog/store.js");

test.after(() => {
  globalThis.fetch = originalFetch;
  rmSync(dataDirectory, { recursive: true, force: true });
});

test("SR-2 uses confirmed block time and ignores failed or unrelated references", async () => {
  const result = await scanChain(null, { maxTxs: 100, sinceTxId: 0 });
  const observation = result.observations.find((item) => item.locator === locator);

  assert.equal(observation?.anchorTime, 1_785_920_618_000);
  assert.equal(observation?.contentHash, contentHash(bundle));
  assert.equal(blockReads, 1, "only the exact confirmed write causes a block lookup");
});

test("SR-2 historical scanning is bounded and resumes from its returned cursor", async () => {
  const targets = new Map([[locator, contentHash(bundle)]]);
  const first = await scanConsensusAnchorBackfill(targets, { maxTxs: 2, budgetMs: 5_000 });

  assert.equal(first.complete, false);
  assert.equal(first.nextCursor, 7);
  assert.equal(first.txsScanned, 2);
  assert.deepEqual(first.observations, [{ locator, contentHash: contentHash(bundle), anchorTime: 1_785_920_618_000 }]);

  const second = await scanConsensusAnchorBackfill(targets, { cursor: first.nextCursor, maxTxs: 2, budgetMs: 5_000 });
  assert.equal(second.nextCursor, 5);
  assert.equal(second.observations.length, 0);
});

test("SR-2 historical scanning does not end at an empty page and resumes at the same cursor", async () => {
  const targets = new Map([[locator, contentHash(bundle)]]);
  emptyPages = true;
  const cut = await scanConsensusAnchorBackfill(targets, { cursor: 8, budgetMs: 5_000 });
  emptyPages = false;
  assert.equal(cut.complete, false);
  assert.equal(cut.nextCursor, 8);

  const resumed = await scanConsensusAnchorBackfill(targets, { cursor: cut.nextCursor, budgetMs: 5_000 });
  assert.equal(resumed.complete, true, "history ends at its first transaction");
  assert.equal(resumed.observations.length, 1);
});

test("SR-2 historical scanning keeps what it finished when its time runs out, and passes no unread write", async () => {
  const targets = new Map([[locator, contentHash(bundle)]]);
  rowsPerPage = 1;
  try {
    silent = 30;
    const unread = await scanConsensusAnchorBackfill(targets, { cursor: 10, budgetMs: 1_000 });
    assert.deepEqual(unread, { observations: [], txsScanned: 1, nextCursor: 9, complete: false },
      "the write in transaction 8 is looked at again, because its block was not read");
    silent = 7;
    const cut = await scanConsensusAnchorBackfill(targets, { cursor: unread.nextCursor, budgetMs: 1_000 });
    assert.deepEqual(cut, { observations: [{ locator, contentHash: contentHash(bundle), anchorTime: 1_785_920_618_000 }],
      txsScanned: 1, nextCursor: 7, complete: false });
  } finally {
    silent = undefined;
    rowsPerPage = 100;
  }
});

test("stored anchor time is hash-bound and retains the earliest consensus observation", () => {
  const first = { value: "first" };
  const second = { value: "second" };
  const storedLocator = `stor-${"2".repeat(40)}`;
  store.recordArtifact({ locator: storedLocator, kind: "bundle", profile: "dacs-v0.1",
    contentHash: contentHash(first), observedAt: 1, anchorTime: 200, data: first });
  store.recordArtifact({ locator: storedLocator, kind: "bundle", profile: "dacs-v0.1",
    contentHash: contentHash(first), observedAt: 2, anchorTime: 300, data: first });
  assert.equal(store.artifactAnchorTime(storedLocator), 200);

  store.recordArtifact({ locator: storedLocator, kind: "bundle", profile: "dacs-v0.1",
    contentHash: contentHash(second), observedAt: 3, data: second });
  assert.equal(store.artifactAnchorTime(storedLocator), undefined, "an overwrite cannot inherit the old content's time");

  assert.equal(store.recordConsensusAnchors([{ locator: storedLocator, contentHash: contentHash(first), anchorTime: 100 }]), 0);
  assert.equal(store.recordConsensusAnchors([{ locator: storedLocator, contentHash: contentHash(second), anchorTime: 400 }]), 1);
  assert.equal(store.artifactAnchorTime(storedLocator), 400);
});
