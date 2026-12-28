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

/** Reads the whole history; every transaction must be in exactly one reply that fits. */
async function fullRead(t: TestContext, sizes: number[]) {
  const calls = history(t, sizes);
  const result = await scanChain(null, { maxTxs: 100_000, now: 1_000_000, tipObservation: { id: sizes.length, since: 0 } });
  assert.equal(result.scanError, undefined);
  assert.equal(result.complete, true);
  assert.equal(result.highestTxId, sizes.length);
  assert.equal(result.txsScanned, sizes.length);
  // A retry repeats the start; the last request at each start is the one that fit.
  const read = calls.filter((p, i) => p.start !== calls[i + 1]?.start);
  let next = sizes.length;
  for (const page of read) {
    assert.equal(page.start === "latest" ? sizes.length : page.start, next, "pages follow each other without a gap or an overlap");
    next -= page.limit;
  }
  assert.ok(next <= 0);
  return { calls, read, tooLarge: calls.length - read.length };
}
const dense = (sizes: number[], from: number, count: number) => sizes.fill(150_000, from, from + count);

test("the page size recovers after one dense stretch in a long history", async t => {
  const { calls, read } = await fullRead(t, dense(Array(20_000).fill(0), 19_900, 12));
  assert.ok(read.some(p => p.limit < 10), "the dense stretch needs small pages");
  assert.ok(read.slice(-150).every(p => p.limit === 100), "the rest is read in full pages");
  assert.ok(calls.length < 250, `${calls.length} reads for 200 full pages`);
});

test("the page size recovers after each of several dense stretches", async t => {
  const sizes: number[] = Array(20_000).fill(0);
  for (const from of [3_000, 7_000, 11_000, 15_000, 19_000]) dense(sizes, from, 12);
  const { calls, read } = await fullRead(t, sizes);
  for (const from of [3_000, 7_000, 11_000, 15_000, 19_000]) {
    assert.ok(read.some(p => p.limit === 100 && Number(p.start) < from && Number(p.start) > from - 1_500), `full pages below ${from}`);
  }
  assert.ok(calls.length < 350, `${calls.length} reads for 200 full pages`);
});

test("a history that stays dense is not probed at every turn", async t => {
  const { read, tooLarge } = await fullRead(t, dense(Array(3_000).fill(0), 0, 3_000));
  assert.ok(tooLarge < read.length / 20, `${tooLarge} replies too large for ${read.length} pages`);
});

test("the page size does not grow inside a split finality window", async t => {
  const before = process.env.DACS_SCAN_FINALITY_DEPTH;
  process.env.DACS_SCAN_FINALITY_DEPTH = "99";
  t.after(() => {
    if (before === undefined) delete process.env.DACS_SCAN_FINALITY_DEPTH;
    else process.env.DACS_SCAN_FINALITY_DEPTH = before;
  });
  const { read } = await fullRead(t, dense(Array(1_000).fill(0), 990, 10));
  assert.ok(read.filter(p => p.start === "latest" || p.start > 901).every(p => p.limit === 6));
  assert.equal(read.at(-1)?.limit, 100);
});

test("a recovered page size still stops at a transaction larger than the limit", async t => {
  const sizes = dense(Array(5_000).fill(0), 4_900, 12);
  sizes[999] = MAX_STORAGE_RESPONSE_BYTES;
  const calls = history(t, sizes);
  const scan = await scanChain(null);
  assert.equal(scan.complete, false);
  assert.match(scan.scanError ?? "", /byte ceiling/);
  assert.deepEqual(calls.at(-1), { start: 1_000, limit: 1 });
  assert.equal(calls.some(p => Number(p.start) < 1_000), false);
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
