/** The one state the status answer names for the public list, and the message the page shows for it. */
import "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { NextRequest } from "next/server";
import * as React from "react";

process.env.DEMOS_RPC = "https://node.test";
process.env.DACS_ADMIN_TOKEN = "list-state-test";
// Every transaction is settled at once, so a complete run reaches the newest one.
process.env.DACS_SCAN_FINALITY_DEPTH = "0";
const { emptyIndex, failedRun, listedIds, newNetwork, node, run, shown, statusBody, store } = await import("./fixtures/indexed-network.js");
const { historyListing, historySeller } = await import("./fixtures/rig-create-history.js");
const { LIST_UPDATE_LIMIT_MS } = await import("../src/catalog/listState.js");
const { LIST_STATES } = await import("../src/catalog/contracts.js");
const { POST: indexNow } = await import("../app/api/dacs/index-now/route.js");
const { default: Home } = await import("../app/page.js");
const { default: Discover } = await import("../app/discover/page.js");

const { renderToStaticMarkup } = createRequire(import.meta.url)("react-dom/server") as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};
const RUN_AT = Date.UTC(2030, 0, 2, 3, 4, 5);
const LAST_UPDATED = "Last updated at 2030-01-02 03:04 UTC.";
const unreadable = () => new Response("", { status: 503 });

/** A complete run at `RUN_AT` over seven transactions, the first of them the Listing "old". */
async function indexedAt(t: TestContext): Promise<void> {
  t.mock.timers.enable({ apis: ["Date"], now: RUN_AT });
  emptyIndex();
  node.history.create(historyListing("old"));
  node.history.transfers(6);
  await run();
}
const later = (t: TestContext, ms: number) => t.mock.timers.setTime(RUN_AT + ms);

test("a complete run that reached the newest transaction is in sync, and only that is green", async (t) => {
  await indexedAt(t);
  assert.deepEqual(await shown(), { state: "in-sync", page: "in sync with chain", green: true });
  node.history.transfers(1);
  assert.deepEqual(await shown(), { state: "behind", page: "1 tx behind chain", green: false });
  node.history.transfers(2);
  assert.deepEqual(await shown(), { state: "behind", page: "3 txs behind chain", green: false });
});

test("a reset during the tip request is reflected in the whole status reply", async (t) => {
  await indexedAt(t);
  node.history.historyReply = () => {
    store.resetCatalogChain("e".repeat(64), true, 7);
    return Response.json({ result: 200, response: [{ id: 7 }] });
  };
  const body = await statusBody();
  assert.equal(body.listState, "network-reset");
  assert.equal(body.generatedAt, 0);
  assert.equal(body.syncedToTx, 0);
  assert.equal(body.txsBehind, 7);
});

test("a newest transaction that cannot be read is not in sync", async (t) => {
  await indexedAt(t);
  node.history.historyReply = unreadable;
  assert.deepEqual(await shown(), { state: "tip-unknown", page: "chain tip unknown · synced to tx 7", green: false });
});

test("a newest transaction below the saved position is not in sync", async (t) => {
  await indexedAt(t);
  node.history = newNetwork("first");
  node.history.create(historyListing("old"));
  assert.deepEqual(await shown(), { state: "update-failed", page: LAST_UPDATED, green: false });
});

test("a failed run is shown until the next complete one, with the time of the last complete run", async (t) => {
  await indexedAt(t);
  later(t, 60_000);
  node.history.blockReplies.set(1, unreadable);
  await failedRun();
  assert.deepEqual(await shown(), { state: "update-failed", page: LAST_UPDATED, green: false });
  node.history.blockReplies.clear();
  await run();
  assert.equal((await shown()).state, "in-sync");
});

test("a list whose last complete run is older than 30 minutes is out of date, whatever the reason", async (t) => {
  await indexedAt(t);
  assert.equal(LIST_UPDATE_LIMIT_MS, 30 * 60_000);
  later(t, LIST_UPDATE_LIMIT_MS);
  assert.equal((await shown()).state, "in-sync");
  later(t, LIST_UPDATE_LIMIT_MS + 1);
  const outOfDate = { state: "out-of-date", page: LAST_UPDATED, green: false };
  assert.deepEqual(await shown(), outOfDate, "no run was started any more");
  node.history.transfers(3);
  assert.deepEqual(await shown(), outOfDate, "a list that is also behind");
  node.history.blockReplies.set(1, unreadable);
  await failedRun();
  assert.deepEqual(await shown(), outOfDate, "a failed run");
});

test("index-now does not make an old list look updated", async (t) => {
  await indexedAt(t);
  store.saveRegistrations([{ primaryClaim: historySeller.claim, displayName: "History", listingAnchors: [] }]);
  later(t, LIST_UPDATE_LIMIT_MS + 1);
  const reply = await indexNow(new NextRequest("https://directory.test/api/dacs/index-now", { method: "POST",
    headers: { authorization: "Bearer list-state-test", "content-type": "application/json" },
    body: JSON.stringify({ claim: historySeller.claim }) }));
  assert.equal(reply.status, 200);
  assert.equal(store.loadStoredCatalog().generatedAt, RUN_AT + LIST_UPDATE_LIMIT_MS + 1);
  assert.deepEqual(await shown(), { state: "out-of-date", page: LAST_UPDATED, green: false });
});

test("before the first index there is no message", async () => {
  emptyIndex();
  assert.deepEqual(await shown(), { state: "not-indexed", page: "", green: false });
  assert.match(renderToStaticMarkup(Home()), /initial chain index/);
});

test("after a reset the empty list is explained on the chip, the home page and the list page", async (t) => {
  await indexedAt(t);
  node.history = newNetwork("second");
  node.history.create(historyListing("new"));
  node.history.transfers(9);
  let pages = 0;
  node.history.historyReply = () => ++pages > 1 ? unreadable() : undefined;
  await failedRun();
  node.history.historyReply = undefined;
  assert.deepEqual(listedIds(), []);
  assert.equal((await statusBody()).generatedAt, 0);
  const message = "The network was reset. The index is being rebuilt.";
  later(t, LIST_UPDATE_LIMIT_MS + 1);
  assert.deepEqual(await shown(), { state: "network-reset", page: message, green: false }, "the reset message goes before the time");
  for (const html of [renderToStaticMarkup(Home()), renderToStaticMarkup(Discover())]) {
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /Catalog summary|indexed sellers|No active services|not been indexed/);
  }
  await run();
  assert.deepEqual(await shown(), { state: "in-sync", page: "in sync with chain", green: true });
  assert.deepEqual(listedIds(), ["new"]);
});

test("the states are named once and every one has a clear name", () => {
  assert.deepEqual([...LIST_STATES], ["in-sync", "behind", "tip-unknown", "update-failed", "out-of-date", "network-reset",
    "other-network", "not-indexed"]);
});
