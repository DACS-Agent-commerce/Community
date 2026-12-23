import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import "./fixtures/isolated-data-dir.js";
import { reindexAll } from "../src/catalog/reindexCore.js";
import { saveRegistrations } from "../src/catalog/store.js";
import { fixtureCommitments } from "./fixtures/commitment-proof.js";
import { vector, maps, dids, registeredDeal, bindingFor } from "./fixtures/current-evidence.js";
import { onPinnedChain, quietNodeAnswer } from "./fixtures/pinned-node.js";

// Community #354: the reindex output names a refused bundle's job, role, locator and reason.
async function refusedLines(t: TestContext, jobId: string) {
  const fixture = await vector(jobId, 9500);
  // The seller copy has no signatures, so its evidence graph fails.
  const seller = { ...fixture.sellerBundle, signatures: [] };
  maps.set(fixture.locators.seller, seller);
  const deal = registeredDeal(jobId, fixture.locators.buyer, fixture.locators.seller);
  saveRegistrations([{ primaryClaim: dids[1], displayName: "seller", listingAnchors: [fixture.locators.listing], deals: [deal],
    bundleBindings: [
      await bindingFor(deal.jobId, "buyer", fixture.locators.buyer, fixture.buyerBundle, 0),
      await bindingFor(deal.jobId, "seller", fixture.locators.seller, seller, 1),
    ] }]);
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/storage-program/")) {
      const data = maps.get(url.split("/").pop() ?? "");
      return new Response(JSON.stringify(data ? { success: true, owner: `0x${dids[1].slice(-64)}`, programName: "dacs:test", data } : { success: false }),
        { status: data ? 200 : 404, headers: { "content-type": "application/json" } });
    }
    return quietNodeAnswer(init?.body);
  });
  const lines: string[] = [];
  await reindexAll({ nodeDeployment: onPinnedChain, log: (line) => lines.push(line), resolveIdentities: async () => [],
    commitment: fixtureCommitments });
  assert.ok(lines.some((line) => line.includes("deals=1 verified=0")), "the pass indexed the deal and left it unverified");
  const refused = lines.filter((line) => line.includes("bundle refused"));
  return { refused, locator: fixture.locators.seller, lines };
}

test("#354 reindex log says why a bundle side was refused", async (t) => {
  const { refused, locator, lines } = await refusedLines(t, "issue-354-reindex");
  assert.deepEqual(refused, [
    `  bundle refused: job "issue-354-reindex" seller copy at ${locator}: required current bundle signatures are missing or invalid`,
  ], lines.join("\n"));
});

test("#354 reindex log writes any job id as a JSON string in printable ASCII", async (t) => {
  // Quote, backslash, C0 controls, DEL, a C1 control, line and paragraph separators, bidi controls,
  // a zero-width space, a byte-order mark, a soft hyphen, two CJK characters and one astral character.
  const jobId = 'a"b\\c\n\r\t\u0000\u001b\u007f\u0085\u2028\u2029\u202e\u202c\u2066\u2069\u200b\ufeff\u00ad\u6ce8\u6587\u{1f600}z';
  const { refused, locator, lines } = await refusedLines(t, jobId);
  const quoted = String.raw`"a\"b\\c\n\r\t\u0000\u001b\u007f\u0085\u2028\u2029\u202e\u202c\u2066\u2069\u200b\ufeff\u00ad\u6ce8\u6587\ud83d\ude00z"`;
  assert.deepEqual(refused, [
    `  bundle refused: job ${quoted} seller copy at ${locator}: required current bundle signatures are missing or invalid`,
  ], lines.join("\n"));
  assert.match(refused[0], /^[\x20-\x7e]+$/, "the whole line is printable ASCII");
  assert.equal(JSON.parse(quoted), jobId, "the logged string reads back as the job id");
});
