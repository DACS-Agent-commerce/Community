import assert from "node:assert/strict";
import test from "node:test";
import { rigRequestCheck } from "../scripts/rig-request-check.js";

test("concurrent rig requests share one gate but the next request must detect drift", async () => {
  let calls = 0;
  let now = 0;
  const gate = rigRequestCheck(async () => {
    calls++;
    if (calls === 2) throw new Error("changed chain");
  }, () => now);
  await Promise.all(Array.from({ length: 20 }, () => gate()));
  assert.equal(calls, 1);
  const responses = await Promise.allSettled(Array.from({ length: 20 }, () => gate()));
  assert.ok(responses.every(r => r.status === "rejected" && r.reason.message === "changed chain"));
  await assert.rejects(gate(), /changed chain/);
  assert.equal(calls, 2);
  now += 1_000;
  await gate();
  assert.equal(calls, 3);
});
