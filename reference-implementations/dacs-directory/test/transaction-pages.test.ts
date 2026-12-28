import "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MAX_STORAGE_RESPONSE_BYTES, StorageResponseTooLarge } from "../src/catalog/artifactLimits.js";
import { scanChain, scanConsensusAnchorBackfill } from "../src/catalog/scan.js";

const targets = new Map([["unused", "hash"]]);
type Page = { start: number | "latest"; limit: number };
function history(t: TestContext, sizes: number[]) {
  const calls: Page[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { message, data } = JSON.parse(String(init?.body)).params[0];
    assert.equal(message, "getTransactions");
    calls.push(data);
    const top = data.start === "latest" ? sizes.length : data.start;
    const rows = [];
    for (let id = top; id > 0 && id > top - data.limit; id--) rows.push({ id, content: "x".repeat(sizes[id - 1]) });
    return Response.json({ result: 200, response: rows });
  });
  return calls;
}

test("a split first page preserves a quiet tip and consumes each transaction once", async t => {
  const calls = history(t, Array(4).fill(550_000));
  const result = await scanChain(null, { now: 1_000_000, tipObservation: { id: 4, since: 0 } });
  assert.equal(result.scanError, undefined);
  assert.equal(result.complete, true);
  assert.equal(result.highestTxId, 4);
  assert.equal(result.txsScanned, 4);
  assert.equal(result.observedTip, 4);
  assert.deepEqual(calls.filter(p => p.start === "latest").map(p => p.limit), [100, 50, 25, 12, 6, 3, 1]);
  assert.deepEqual(calls.filter(p => p.limit === 1).map(p => p.start), ["latest", 3, 2, 1]);
});

test("backfill shrinks the identical range without charging failed reads to its budget", async t => {
  const calls = history(t, [0, 0, 550_000, 550_000]);
  const result = await scanConsensusAnchorBackfill(targets, { cursor: 4, maxTxs: 2 });
  assert.deepEqual(calls, [{ start: 4, limit: 2 }, { start: 4, limit: 1 }, { start: 3, limit: 1 }]);
  assert.equal(result.txsScanned, 2);
  assert.equal(result.nextCursor, 2);
  assert.equal(result.complete, false);
});

test("a single oversized transaction stops both readers at its cursor", async t => {
  const calls = history(t, [0, MAX_STORAGE_RESPONSE_BYTES, 0]);
  const scan = await scanChain(null);
  assert.equal(scan.complete, false);
  assert.match(scan.scanError ?? "", /byte ceiling/);
  assert.deepEqual(calls.at(-1), { start: 2, limit: 1 });
  assert.equal(calls.some(p => p.start === 1), false);
  calls.length = 0;
  await assert.rejects(scanConsensusAnchorBackfill(targets, { cursor: 2, maxTxs: 2 }), StorageResponseTooLarge);
  assert.deepEqual(calls, [{ start: 2, limit: 2 }, { start: 2, limit: 1 }]);
});

test("backfill keeps its finished pages when the time runs out in a later one", async t => {
  let slow = 2;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { start } = JSON.parse(String(init?.body)).params[0].data;
    if (start !== slow) return Response.json({ result: 200, response: [{ id: start }, { id: start - 1 }] });
    const signal = init!.signal!;
    // The deadline's own timer does not keep the process alive.
    const alive = setInterval(() => {}, 1_000);
    return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => {
      clearInterval(alive);
      reject(signal.reason);
    }));
  });
  const cut = await scanConsensusAnchorBackfill(targets, { cursor: 6, budgetMs: 1_000 });
  assert.deepEqual(cut, { observations: [], txsScanned: 4, nextCursor: 2, complete: false });
  await assert.rejects(scanConsensusAnchorBackfill(targets, { cursor: 2, budgetMs: 1_000 }), /timeout|timed out/,
    "a first page without an answer moves nothing");
  slow = 0;
  assert.equal((await scanConsensusAnchorBackfill(targets, { cursor: cut.nextCursor, budgetMs: 1_000 })).complete, true);
});

test("an ordinary RPC failure is never retried as a size limit", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ result: 503 }));
  const result = await scanChain(null);
  assert.equal(result.complete, false);
  assert.match(result.scanError ?? "", /503/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("an empty first pass can publish, but a later reset must roll back even at an unchanged tip", async t => {
  const { reindexAll } = await import("../src/catalog/reindexCore.js");
  const { loadScanState, loadCatalogChain, loadStoredCatalog, catalogHold } = await import("../src/catalog/store.js");
  const { onPinnedChain, pinnedNodeAnswer, quietNodeAnswer } = await import("./fixtures/pinned-node.js");
  const run = () => reindexAll({ nodeDeployment: onPinnedChain, log() {} });
  let empty = true;
  let checks = 0;
  let change = false;
  const rows = [4, 3, 2, 1].map(id => ({ id, blockNumber: id, type: "transfer" }));
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { message, data } = JSON.parse(String(init?.body)).params[0];
    if (empty) return pinnedNodeAnswer(init?.body) ?? Response.json({ result: 200, response: [] });
    if (change && message === "getBlockByNumber" && data.blockNumber === 2 && ++checks > 1) {
      return Response.json({ result: 200, response: { status: "confirmed", number: 2, hash: "a".repeat(64) } });
    }
    return quietNodeAnswer(init?.body, rows);
  });
  assert.equal((await run()).cursor, 0);
  assert.equal(loadScanState().chainBlock?.number, 1);
  empty = false;
  assert.equal((await run()).cursor, 2);
  const published = loadStoredCatalog();
  change = true;
  await assert.rejects(run(), /block 2 has another hash/);
  assert.equal(checks, 2);
  assert.deepEqual(loadStoredCatalog(), published);
  assert.equal(catalogHold().rebuilding, true);
  assert.equal(loadCatalogChain()?.readySchema, null);
  change = false;
  assert.equal((await run()).cursor, 2);
  assert.equal(catalogHold().rebuilding, false);
});
