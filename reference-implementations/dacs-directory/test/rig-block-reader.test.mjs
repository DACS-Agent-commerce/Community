import assert from "node:assert/strict";
import test from "node:test";
import { rigBlockReader } from "../src/catalog/rigBlockReader.ts";

test("a failed retry does not turn a new Listing in the same block into an omission", async () => {
  const reads = [];
  const { blocks, check } = rigBlockReader(2, async number => {
    reads.push(number);
    if (number === 41) throw new Error("temporary failure");
    return null;
  });
  assert.equal(await check({ blockNumber: 41, retry: true }), undefined);
  assert.equal(await check({ blockNumber: 41, retry: true }), undefined);
  assert.equal(await check({ blockNumber: 42 }), undefined);
  assert.equal(blocks.has(41), false);
  assert.equal(blocks.get(42), null);
  assert.match(await check({ blockNumber: 41 }), /block 41 could not be read: temporary failure/);
  assert.match(await check({ blockNumber: 43 }), /exceeded 2 block reads/);
  assert.deepEqual(reads, [41, 42]);
});
