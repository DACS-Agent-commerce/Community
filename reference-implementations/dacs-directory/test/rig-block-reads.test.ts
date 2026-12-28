import { isolatedDataDir } from "./fixtures/isolated-data-dir.js";
import "./rig/fixture-sdk.mjs";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { rigFacts } from "./fixtures/rig-facts.js";

// Load a private profile before any catalog module. No running rig is needed.
const { rpc, chainIdentity } = rigFacts;
const payload = {
  chain: { genesisHash: chainIdentity }, rpcOrigins: [rpc], directoryOrigins: ["http://127.0.0.1:8788"],
  deployment: { payload: { endpoint: rpc } },
};
const keys = generateKeyPairSync("ed25519");
const profile = JSON.stringify({
  payload, publicKey: keys.publicKey.export({ type: "spki", format: "pem" }),
  signature: sign(null, Buffer.from(JSON.stringify(payload)), keys.privateKey).toString("base64"),
});
const path = join(isolatedDataDir, "profile.json");
writeFileSync(path, profile);
Object.assign(process.env, {
  DACS_DIRECTORY_DATA: join(isolatedDataDir, "data"),
  DACS_DIRECTORY_NETWORK: "rig", DACS_DIRECTORY_RIG_PROFILE: path, DACS_DIRECTORY_HOST: "127.0.0.1",
  DACS_DIRECTORY_RIG_PROFILE_SHA256: createHash("sha256").update(profile).digest("hex"),
  NEXT_PUBLIC_DIRECTORY_URL: payload.directoryOrigins[0], PORT: "8788",
  DEMOS_RPC: rpc, NEXT_PUBLIC_DEMOS_RPC: rpc, DEMOS_CHAIN_IDENTITY: chainIdentity,
});
const { scanChain } = await import("../src/catalog/scan.js");
const { blockToSave } = await import("../src/catalog/savedBlock.js");
const { reindexAll } = await import("../src/catalog/reindexCore.js");
const store = await import("../src/catalog/store.js");

const hash = (id: number) => id.toString(16).padStart(64, "0");
const confirmed = (number: number, listed: string[]) => Response.json({
  result: 200, response: {
    number, status: "confirmed", hash: hash(number),
    content: { timestamp: 1, ordered_transactions: listed },
    validation_data: { signatures: { ["0x" + "aa".repeat(32)]: "0x" + "bb".repeat(64) } },
  },
});

test("a newer rig transaction must actually appear in the saved block", async t => {
  const block = { number: 10, hash: hash(10), firstHash: hash(1) };
  const tx = { number: 10, transactionHash: hash(101), txId: 101 };
  let listed: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)).params[0];
    assert.equal(call.message, "getBlockByNumber");
    return confirmed(call.data.blockNumber, listed);
  });
  await assert.rejects(blockToSave(tx, block, undefined, 100), /does not list transaction 101/);
  await assert.rejects(blockToSave({ ...tx, number: 9 }, block, undefined, 100), /below the saved block/);
  await assert.rejects(blockToSave({ ...tx, hash: hash(11) }, block, undefined, 100), /another hash/);
  listed = [tx.transactionHash];
  assert.deepEqual(await blockToSave(tx, block, undefined, 100), block);
});

test("repeatedly omitted CREATEs rotate without losing their proof or revisiting history", async t => {
  const owed = Array.from({ length: 33 }, (_, i) => ({
    txId: i + 1, blockNumber: 101 + i, transactionHash: hash(i + 1),
    locator: "stor-" + hash(i + 1).slice(-40), proof: hash(200 + i),
  }));
  let reads: number[] = [];
  let visible = false;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (String(input).includes("/storage-program/")) return new Response(null, { status: 404 });
    const { message, data } = JSON.parse(String(init?.body)).params[0];
    if (message === "getTransactions") {
      assert.equal(data.start, "latest");
      return Response.json({ result: 200, response: [{ id: 82 }, { id: 81 }, { id: 80 }] });
    }
    assert.equal(message, "getBlockByNumber");
    reads.push(data.blockNumber);
    return confirmed(data.blockNumber, visible ? [hash(33)] : []);
  });
  const run = (waiting: typeof owed) => scanChain(null, {
    sinceTxId: 80, checkedRigCreates: { throughTxId: 80, owed: waiting },
  });
  const second = await run(owed);
  assert.equal(second.complete, true);
  assert.equal(second.rigCreatesOwed?.length, 33);
  assert.deepEqual(Object.keys(second.rigListingCreates ?? {}), []);
  reads = [];
  visible = true;
  const third = await run(second.rigCreatesOwed!);
  assert.equal(third.complete, true);
  assert.deepEqual(reads, owed.slice(0, 32).map(entry => entry.blockNumber));
  assert.deepEqual(Object.keys(third.rigListingCreates ?? {}), []);
  reads = [];
  const fourth = await run(third.rigCreatesOwed!);
  assert.equal(fourth.complete, true);
  assert.equal(reads[0], 133);
  assert.equal(fourth.rigCreatesOwed?.length, 32);
  assert.deepEqual({ ...fourth.rigListingCreates }, { [owed[32].locator]: owed[32].proof });
});

/**
 * A rig of eight transfers, each in the block of its own number, published through transaction 6. An upgrade
 * replay then saved its CREATE checks through transaction 2 only. `changed` names a block that got another hash.
 */
async function partlyReplayed(t: TestContext) {
  const node = { changed: 0, unread: 0, pagesFail: false, tip: 8, blockReads: [] as number[] };
  process.env.DACS_SCAN_FINALITY_DEPTH = "2";
  t.after(() => { delete process.env.DACS_SCAN_FINALITY_DEPTH; });
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { message, data } = JSON.parse(String(init?.body)).params[0];
    if (message === "getTransactions") {
      if (node.pagesFail && data.limit > 1) return new Response("", { status: 503 });
      const newest = data.start === "latest" ? node.tip : data.start;
      return Response.json({ result: 200, response: Array.from({ length: Math.min(newest, data.limit) }, (_, i) => newest - i)
        .map(id => ({ id, hash: hash(1000 + id), blockNumber: id, status: "confirmed", type: "transfer", content: "{}" })) });
    }
    assert.equal(message, "getBlockByNumber");
    const number: number = data.blockNumber;
    node.blockReads.push(number);
    if (number === node.unread) return new Response("", { status: 503 });
    return Response.json({ result: 200, response: { number, status: "confirmed",
      hash: number === node.changed ? "f".repeat(64) : hash(number),
      content: { timestamp: 1, ordered_transactions: [hash(1000 + number)] } } });
  });
  const run = () => reindexAll({ log() {}, resolveIdentities: async () => ({}),
    nodeDeployment: async () => ({ ok: true, build: "fixture", chainIdentity, firstBlockHash: hash(1), warning: null }) });
  store.resetCatalogChain(chainIdentity, true, null);
  assert.equal((await run()).cursor, 6);
  const state = store.loadScanState();
  assert.equal(state.chainBlock?.number, 6);
  const buyer = "0x" + "b".repeat(64);
  store.saveScanState({ ...state,
    deals: { old: { jobId: "old", rail: "test", buyerBundleRef: "stor-" + "c".repeat(40), owners: { buyer, seller: "" } } },
    rigCreateProgress: { throughTxId: 2, block: { number: 2, hash: hash(2), firstHash: hash(1) }, creates: {}, owed: [] } });
  store.invalidateCatalogChain(chainIdentity);
  node.blockReads = [];
  return { node, run, oldDeals: () => Object.keys(store.loadScanState().deals).length };
}

test("a restore above partial CREATE checks is noticed at the published block", async t => {
  const { node, run, oldDeals } = await partlyReplayed(t);
  // Block 2, block 1 and the newest transaction stay the same.
  node.changed = 6;
  node.pagesFail = true;
  await assert.rejects(run(), /chain scan failed/);
  assert.equal(oldDeals(), 0, "nothing of the replaced history is kept");
  assert.equal(store.loadScanState().rigCreateProgress, undefined);
  assert.equal(store.loadScanState().lastSeenTxId, 0);
  assert.equal(store.catalogHold().rebuilding, true, "the list is hidden until a complete pass");
  node.pagesFail = false;
  assert.equal((await run()).cursor, 6);
  assert.equal(store.loadScanState().chainBlock?.hash, "f".repeat(64));
  assert.equal(oldDeals(), 0);
});

test("a published block that cannot be read above partial CREATE checks clears and publishes nothing", async t => {
  const { node, run, oldDeals } = await partlyReplayed(t);
  const before = store.loadScanState();
  node.unread = 6;
  await assert.rejects(run(), /block 6 could not be read/);
  assert.deepEqual(store.loadScanState(), { ...before, lastChainTip: 8 });
  // The block of the partial checks still proves a reset by itself.
  node.changed = 2;
  node.pagesFail = true;
  await assert.rejects(run(), /chain scan failed/);
  assert.equal(oldDeals(), 0);
});

test("an unchanged rig completes from partial CREATE checks and reads both saved blocks before publishing", async t => {
  const { node, run, oldDeals } = await partlyReplayed(t);
  assert.equal((await run()).cursor, 6);
  assert.deepEqual(node.blockReads, [6, 2, 6, 2]);
  assert.equal(oldDeals(), 1);
  assert.equal(store.loadScanState().rigCreateProgress, undefined);
  node.blockReads = [];
  await run();
  assert.deepEqual(node.blockReads, [6, 6], "the published block alone after a complete pass");
});

test("dropping CREATE checks above the tip also drops their upgrade mark", async t => {
  const { node, run } = await partlyReplayed(t);
  const state = store.loadScanState();
  store.saveScanState({ ...state, rigCreateProgress: { ...state.rigCreateProgress!, throughTxId: 9 } });
  node.pagesFail = true;
  await assert.rejects(run(), /chain scan failed/);
  assert.equal(store.loadScanState().rigCreateProgress, undefined);
  assert.equal(store.loadScanState().rigCreateRetries, undefined, "the next run still replays every CREATE");
});
