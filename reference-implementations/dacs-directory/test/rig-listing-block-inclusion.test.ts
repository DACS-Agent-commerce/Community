import "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { confirmedBlockIncludes, confirmedBlockInclusion, parseConfirmedBlock } from "../src/catalog/listingFinality.js";
import { scanChain } from "../src/catalog/scan.js";

const createFixture = JSON.parse(
  readFileSync(new URL("./fixtures/rig-listing-create.json", import.meta.url), "utf8").trimEnd(),
) as {
  storageAddress: string;
  programName: string;
  metadata: Record<string, unknown>;
  data: Record<string, unknown> & { signature: { signer: string } };
};

const txHash = "1".repeat(64);
const blockHash = "2".repeat(64);
const validSignatures = { [`0x${"aa".repeat(32)}`]: `0x${"bb".repeat(64)}` };

function blockWith(overrides: Record<string, unknown> = {}) {
  return {
    status: "confirmed",
    number: 23,
    hash: blockHash,
    content: { timestamp: 1_786_360_000, ordered_transactions: [txHash] },
    validation_data: { signatures: validSignatures },
    ...overrides,
  };
}

test("testnet mode makes no extra block call for confirmed Listing CREATE rows", async (t) => {
  assert.notEqual(process.env.DACS_DIRECTORY_NETWORK, "rig");
  const originalFetch = globalThis.fetch;
  const savedDepth = process.env.DACS_SCAN_FINALITY_DEPTH;
  process.env.DACS_SCAN_FINALITY_DEPTH = "0";
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (savedDepth === undefined) delete process.env.DACS_SCAN_FINALITY_DEPTH;
    else process.env.DACS_SCAN_FINALITY_DEPTH = savedDepth;
  });

  const owner = `0x${createFixture.data.signature.signer.slice(-64)}`;
  const address = createFixture.storageAddress;
  const envelope = {
    from: owner,
    nonce: 1,
    type: "storageProgram",
    to: address,
    data: ["storageProgram", createFixture],
  };
  const txRow = {
    id: 1,
    status: "confirmed",
    blockNumber: 23,
    hash: txHash,
    type: "storageProgram",
    to: address,
    content: JSON.stringify(envelope),
  };

  let blockCalls = 0;
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === `/storage-program/${address}`) {
      return Response.json({
        success: true,
        owner,
        programName: createFixture.programName,
        storageAddress: address,
        metadata: createFixture.metadata,
        data: createFixture.data,
      });
    }
    const call = JSON.parse(String(init?.body)).params?.[0];
    if (call?.message === "getBlockByNumber") {
      blockCalls++;
      return Response.json({ result: 500, response: null });
    }
    if (call?.message === "getTransactions") {
      return Response.json({ result: 200, response: call.data?.start === "latest" ? [txRow] : [] });
    }
    throw new Error(`unexpected nodeCall ${String(call?.message)}`);
  };

  const scan = await scanChain(null, { sinceTxId: 0 });
  assert.equal(scan.complete, true);
  assert.equal(scan.rigListingCreates, undefined);
  assert.equal(scan.listings.get(address), owner);
  assert.equal(blockCalls, 0, "testnet scan must not call getBlockByNumber for Listing CREATE rows");
});

test("shared confirmedBlockInclusion accepts confirmed blocks and rejects omitting or malformed blocks", () => {
  const accepted = confirmedBlockInclusion(blockWith(), 23, txHash.toUpperCase());
  assert.ok(accepted);
  assert.equal(accepted.number, 23);
  assert.equal(accepted.hash, blockHash);
  assert.equal(accepted.timestamp, 1_786_360_000_000);
  assert.equal(confirmedBlockIncludes(accepted, txHash), true);
  assert.equal(confirmedBlockIncludes(accepted, "9".repeat(64)), false);
  assert.equal(confirmedBlockIncludes(accepted, "not-a-hash"), false);

  const stringContent = confirmedBlockInclusion(
    blockWith({ content: JSON.stringify({ timestamp: 1_786_360_000_123, ordered_transactions: [txHash] }) }),
    23,
    txHash,
  );
  assert.equal(stringContent?.timestamp, 1_786_360_000_123);

  for (const [label, rawBlock, number, hash] of [
    ["null block", null, 23, txHash],
    ["negative block number", blockWith({ number: -1 }), -1, txHash],
    ["fractional block number", blockWith({ number: 1.5 }), 1.5, txHash],
    ["wrong block number", blockWith({ number: 24 }), 23, txHash],
    ["unconfirmed status", blockWith({ status: "pending" }), 23, txHash],
    ["malformed block hash", blockWith({ hash: `0x${blockHash}` }), 23, txHash],
    ["negative timestamp", blockWith({ content: { timestamp: -1, ordered_transactions: [txHash] } }), 23, txHash],
    ["missing ordered_transactions", blockWith({ content: { timestamp: 1_786_360_000 } }), 23, txHash],
    ["omits transaction hash", blockWith({ content: { timestamp: 1_786_360_000, ordered_transactions: [] } }), 23, txHash],
    ["missing validator signatures", blockWith({ validation_data: undefined }), 23, txHash],
    ["empty validator signatures", blockWith({ validation_data: { signatures: {} } }), 23, txHash],
    ["malformed validator signature", blockWith({ validation_data: { signatures: { [`0x${"aa".repeat(32)}`]: "0x1234" } } }), 23, txHash],
    ["malformed tx hash", blockWith(), 23, "bad"],
  ] as const) {
    assert.equal(confirmedBlockInclusion(rawBlock, number, hash), null, label);
  }
  assert.equal(parseConfirmedBlock(blockWith({ content: "not json" }), 23), null);
});
