/** What every page and API answers while the node serves another network than the configured one. */
import "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { NextRequest } from "next/server";
import * as React from "react";

import type { SellerRecord } from "../src/catalog/types.js";

process.env.DEMOS_RPC = "https://node.test";
process.env.DACS_SCAN_FINALITY_DEPTH = "2";
const { asSavedByAnEarlierRelease, db, emptyIndex, failedRun, lastRunStart, listedIds, newNetwork, node, run, shown, shownDuringRun,
  standInGate, store } = await import("./fixtures/indexed-network.js");
const { CreateHistory, historyListing, historySeller } = await import("./fixtures/rig-create-history.js");
const { kitSeller, locator, revocationMarker } = await import("./fixtures/kit-listing.js");
const { listingSummarySchema } = await import("../src/catalog/contracts.js");
const { fetchArtifact } = await import("../src/components/verify-deal-requests.js");
const { GET: listings } = await import("../app/api/dacs/listings/route.js");
const { GET: listing } = await import("../app/api/dacs/listings/[listingId]/[version]/route.js");
const { GET: seller } = await import("../app/api/dacs/sellers/[primaryClaimRef]/route.js");
const { GET: inspect } = await import("../app/api/dacs/inspect-service/[listingId]/[version]/route.js");
const { GET: bundles } = await import("../app/api/dacs/bundles/[jobId]/route.js");
const { GET: lookup } = await import("../app/api/dacs/lookup/route.js");
const { GET: artifact } = await import("../app/api/dacs/artifact/route.js");
const { GET: derive } = await import("../app/api/dacs/derive/route.js");
const { GET: dealOwners } = await import("../app/api/dacs/deal-owners/route.js");
const { GET: wellKnownFiles } = await import("../app/api/dacs/wellknown-files/route.js");
const { default: sitemap } = await import("../app/sitemap.js");
const { default: Home } = await import("../app/page.js");
const { default: Discover } = await import("../app/discover/page.js");
const { default: SellerPage, generateMetadata: sellerMetadata } = await import("../app/seller/[claim]/page.js");
const { default: ServicePage, generateMetadata: serviceMetadata } = await import("../app/service/[seller]/[listingId]/[version]/page.js");
const { default: DealPage } = await import("../app/deal/[ref]/page.js");

const { renderToStaticMarkup } = createRequire(import.meta.url)("react-dom/server") as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};
const MESSAGE = /^The network has changed\. This list is from the previous network, last updated at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/;
const claim = historySeller.claim;
const jobId = "job-1";

/** An index with an active and a withdrawn Listing, whose stored seller carries every kind of checked claim. */
async function checkedList(): Promise<void> {
  emptyIndex();
  const withdrawn = historyListing("withdrawn");
  node.history.create(historyListing("old"));
  node.history.create(withdrawn);
  node.history.program(locator(1), historySeller.owner, "withdrawal", revocationMarker(historySeller, withdrawn, Date.now()));
  node.history.transfers(4);
  await run();
  const catalog = store.loadStoredCatalog();
  const [indexed] = catalog.sellers;
  const checked: SellerRecord = {
    ...indexed, ownerRegistered: true, identityTier: "verified", identityLinksPresent: true,
    cci: [{ kind: "web2", platform: "github", handle: "seller", ref: "cci:github:seller" }],
    listings: indexed.listings.map((entry) => ({ ...entry, publicEndpoint: "https://seller.example.org/agent",
      reachabilityHint: { status: "reachable", checkedAt: Date.now() } })),
    deals: [{ jobId, rail: "pay-dem", buyerBundleRef: locator(8), sellerBundleRef: locator(9),
      owners: { buyer: kitSeller(13).claim, seller: claim }, outcome: "completed", verifiedAt: 1, finalisedAt: 1,
      signatureVerified: true, refsVerified: true, reputationEligible: true }],
  };
  store.saveCatalog({ ...catalog, sellers: [checked] });
}

/** Point the node at another network and let one run be refused by the gate. */
async function otherNetwork(): Promise<void> {
  node.history = newNetwork("other");
  node.history.chainIdentity = "e".repeat(64);
  node.history.create(historyListing("other"));
  assert.match(await failedRun(), /WRONG_CHAIN/);
}

const ask = (path: string, headers?: Record<string, string>) => new NextRequest(`https://directory.test${path}`, { headers });
const listingPath = `old/1?seller=${encodeURIComponent(claim)}`;
const listingParams = () => ({ params: Promise.resolve({ listingId: "old", version: "1" }) });
type Get = (headers?: Record<string, string>) => Response | Promise<Response>;
/** Answers that carry Listings, sellers or deals: they name the state and make no claim. */
const NAMED: Record<string, Get> = {
  "api/dacs/listings/route.ts": (headers) => listings(ask("/api/dacs/listings", headers)),
  "api/dacs/sellers/[primaryClaimRef]/route.ts": (headers) =>
    seller(ask(`/api/dacs/sellers/${encodeURIComponent(claim)}`, headers), { params: Promise.resolve({ primaryClaimRef: claim }) }),
  "api/dacs/bundles/[jobId]/route.ts": (headers) => bundles(ask(`/api/dacs/bundles/${jobId}`, headers), { params: Promise.resolve({ jobId }) }),
  "api/dacs/lookup/route.ts": (headers) => lookup(ask(`/api/dacs/lookup?claim=${claim}`, headers)),
};
/** Answers that hand out one signed Listing or artifact, or derive or inspect one: they are refused. */
const REFUSED: Record<string, Get> = {
  "api/dacs/listings/[listingId]/[version]/route.ts": (headers) => listing(ask(`/api/dacs/listings/${listingPath}`, headers), listingParams()),
  "api/dacs/inspect-service/[listingId]/[version]/route.ts": (headers) =>
    inspect(ask(`/api/dacs/inspect-service/${listingPath}`, headers), listingParams()),
  "api/dacs/artifact/route.ts": (headers) => artifact(ask(`/api/dacs/artifact?ref=${locator(8)}`, headers)),
  "api/dacs/derive/route.ts": (headers) => derive(ask(`/api/dacs/derive?claim=${claim}&serviceId=old`, headers)),
  "api/dacs/deal-owners/route.ts": (headers) => dealOwners(ask(`/api/dacs/deal-owners?jobId=${jobId}`, headers)),
  "api/dacs/wellknown-files/route.ts": (headers) => wellKnownFiles(ask(`/api/dacs/wellknown-files?claim=${claim}`, headers)),
};

const markup = (page: React.ReactElement) => renderToStaticMarkup(page);
const text = (html: string) => html.replace(/<script.*?<\/script>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const PAGES: Record<string, () => Promise<string>> = {
  "page.tsx": async () => markup(Home()),
  "discover/page.tsx": async () => markup(Discover()),
  "seller/[claim]/page.tsx": async () => markup(await SellerPage({ params: Promise.resolve({ claim: encodeURIComponent(claim) }) })),
  "service/[seller]/[listingId]/[version]/page.tsx": async () => markup(await ServicePage({ params: Promise.resolve(
    { seller: encodeURIComponent(claim), listingId: "old", version: "1" }) })),
  "deal/[ref]/page.tsx": async () => markup(await DealPage({ params: Promise.resolve({ ref: locator(8) }),
    searchParams: Promise.resolve({ buyer: kitSeller(13).claim, seller: claim }) })),
};
/** Routes and pages that show nothing of the stored list: they answer as always. */
const UNCHANGED = [
  // The status answer names the state itself; the sitemap has its own test below.
  "api/dacs/status/route.ts", "sitemap.ts",
  // Machine manifests, fixed texts and schemas.
  ".well-known/agent.json/route.ts", ".well-known/dacs-directory.json/route.ts", "api/dacs/route.ts", "llms.txt/route.ts",
  "openapi.json/route.ts", "robots.ts", "schemas/listing-summary.schema.json/route.ts", "schemas/listing-summary.v2.schema.json/route.ts",
  "home-proposal/page.tsx", "how-it-works/page.tsx", "register/page.tsx",
  // The page reads a deal only through the refused artifact and deal-owners routes.
  "verify/page.tsx",
  // Health, the seller's own submissions, and index runs, which have the gate themselves.
  "api/health/route.ts", "api/dacs/build-listing/route.ts", "api/dacs/confirm-listing/route.ts", "api/dacs/prepare-registration/route.ts",
  "api/dacs/register/route.ts", "api/dacs/register-domain/route.ts", "api/dacs/index-now/route.ts", "api/dacs/reindex/route.ts",
  // A fixture run that reads neither the list nor a node.
  "api/dacs/counterparty-evidence/run/route.ts",
];

/** Every place in an answer that says something is checked, available or on offer. */
function claims(value: unknown, at = ""): string[] {
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, member]) => key === "inspection" ? [`${at}/${key}`] : claims(member, `${at}/${key}`));
  }
  return value === true || ["active", "verified", "institutional", "reachable"].includes(String(value)) ? [at] : [];
}

test("every route and page is one of: names the state, refuses, shows the message, or never shows the list", () => {
  const served = readdirSync(new URL("../app", import.meta.url), { recursive: true, encoding: "utf8" })
    .filter((path) => /(^|\/)(route\.tsx?|page\.tsx|sitemap\.ts|robots\.ts)$/.test(path));
  assert.deepEqual(served.sort(), [...Object.keys(NAMED), ...Object.keys(REFUSED), ...Object.keys(PAGES), ...UNCHANGED].sort());
});

test("while the node serves another network every answer with the list names the state and claims nothing", async () => {
  await checkedList();
  const claimed = async (path: string) => claims(await (await NAMED[path]()).json());
  assert.ok((await claimed("api/dacs/listings/route.ts")).length > 0, "the list makes claims on its own network");
  assert.ok((await claimed("api/dacs/sellers/[primaryClaimRef]/route.ts")).length > 0);
  const stored = store.loadStoredCatalog();
  await otherNetwork();
  for (const [path, get] of Object.entries(NAMED)) {
    const reply = await get();
    assert.equal(reply.status, 200, path);
    const body = await reply.json();
    assert.equal(body.listState, "other-network", path);
    assert.match(body.listMessage, MESSAGE, path);
    assert.deepEqual(claims(body), [], path);
  }
  const page = await (await NAMED["api/dacs/listings/route.ts"]()).json();
  assert.deepEqual(page.listings.map((entry: { listingId: string; status?: string }) => [entry.listingId, entry.status]).sort(),
    [["old", undefined], ["withdrawn", "revoked"]], "the list stays, and a withdrawal stays a withdrawal");
  const validate = new Ajv2020({ validateFormats: false }).compile(listingSummarySchema);
  for (const entry of page.listings) assert.ok(validate(entry), JSON.stringify(validate.errors));
  assert.deepEqual(store.loadStoredCatalog(), stored, "the stored values are unchanged");
});

test("while the node serves another network no signed Listing, artifact, derivation or inspection is handed out", async () => {
  await checkedList();
  assert.equal((await REFUSED["api/dacs/listings/[listingId]/[version]/route.ts"]()).status, 200);
  assert.equal((await REFUSED["api/dacs/inspect-service/[listingId]/[version]/route.ts"]()).status, 200);
  await otherNetwork();
  for (const [path, get] of Object.entries(REFUSED)) {
    node.history.storageReads = 0;
    const reply = await get();
    assert.equal(reply.status, 409, path);
    assert.equal(reply.headers.get("cache-control"), "no-store", path);
    const body = await reply.json();
    assert.equal(body.listState, "other-network", path);
    assert.match(body.listMessage, MESSAGE, path);
    assert.equal(body.error, body.listMessage, path);
    assert.equal(node.history.storageReads, 0, `${path}: nothing is read from the other network`);
  }
});

test("a client that holds an earlier answer is not told that it still stands", async () => {
  await checkedList();
  const cached = { ...NAMED, ...REFUSED };
  const held = new Map<Get, string>();
  for (const get of Object.values(cached)) {
    const etag = (await get()).headers.get("etag");
    if (etag) held.set(get, etag);
  }
  assert.equal(held.size, 4, "the list, the seller, the single Listing and its inspection have an ETag");
  for (const [get, etag] of held) assert.equal((await get({ "if-none-match": etag })).status, 304);
  await otherNetwork();
  for (const [get, etag] of held) {
    const reply = await get({ "if-none-match": etag });
    assert.notEqual(reply.status, 304);
    assert.equal(reply.headers.get("cache-control"), "no-store");
  }
});

test("while the node serves another network every page shows the message and nothing to check or buy", async () => {
  await checkedList();
  const marks = /class="(badge|check)|✓|catalog summary|\/api\/dacs\/(listings|inspect-service)\//i;
  const steps = /verif|\bbuy|inspect|<button|active service|Begin with agent|ld\+json/i;
  for (const path of ["seller/[claim]/page.tsx", "service/[seller]/[listingId]/[version]/page.tsx"]) {
    const html = await PAGES[path]();
    assert.doesNotMatch(html, /The network has changed/, path);
    assert.match(html, marks, `${path} has marks on its own network`);
    assert.match(html, steps, `${path} has steps on its own network`);
  }
  await otherNetwork();
  for (const [path, render] of Object.entries(PAGES)) {
    const html = await render();
    const message = text(html).match(/The network has changed\..*? UTC\./)?.[0];
    assert.match(message ?? "", MESSAGE, path);
    assert.doesNotMatch(html, marks, path);
    // The home page keeps its fixed text about what the Directory does.
    if (path !== "page.tsx") assert.doesNotMatch(html, steps, path);
  }
  assert.match(text(await PAGES["discover/page.tsx"]()), /Kit market report/, "the list stays readable");
  const described = [await sellerMetadata({ params: Promise.resolve({ claim: encodeURIComponent(claim) }) }),
    await serviceMetadata({ params: Promise.resolve({ seller: encodeURIComponent(claim), listingId: "old", version: "1" }) })];
  for (const metadata of described) {
    assert.match(String(metadata.description), MESSAGE);
    assert.equal(metadata.alternates, undefined);
  }
});

test("a deal check in the browser ends with the message, never with a result", async (t) => {
  await checkedList();
  await otherNetwork();
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => artifact(ask(String(input))));
  await assert.rejects(fetchArtifact(`ref=${locator(8)}`), (error: Error) => MESSAGE.test(error.message));
});

test("the sitemap leaves the Listings and sellers of another network out", async () => {
  await checkedList();
  const listed = () => sitemap().map(({ url }) => new URL(url).pathname).filter((path) => /^\/(service|seller)\//.test(path)).length;
  assert.equal(listed(), 2);
  await otherNetwork();
  assert.equal(listed(), 0);
  assert.ok(sitemap().length > 0, "the fixed pages stay");
});

test("the earlier answers return once the configured network is back and a run completes", async () => {
  emptyIndex();
  node.history.create(historyListing("old"));
  node.history.transfers(6);
  await run();
  const own = node.history;
  const RUN_TIMES = ["catalogObservedAt", "scanProgress", "computedAt", "windowStart", "windowEnd"];
  const answers = async () => JSON.stringify(await Promise.all(["api/dacs/listings/route.ts", "api/dacs/sellers/[primaryClaimRef]/route.ts"]
    .map(async (path) => (await NAMED[path]()).json())), (key, value) => RUN_TIMES.includes(key) ? undefined : value);
  const before = await answers();
  await otherNetwork();
  assert.notEqual(await answers(), before);
  node.history = own;
  await run();
  assert.equal(await answers(), before);
  assert.equal((await REFUSED["api/dacs/listings/[listingId]/[version]/route.ts"]()).status, 200);
  assert.deepEqual(listedIds(), ["old"]);
  assert.equal((await shown()).state, "behind", "two transactions are not settled yet");
});

test("once the operator sets the new identity the old catalogue is cleared and the new network read from its start", async (t) => {
  await checkedList();
  store.saveRegistrations([{ primaryClaim: claim, displayName: "History", listingAnchors: [] }]);
  await otherNetwork();
  configure(t, newIdentity.chainIdentity);
  node.history.transfers(4);
  // The gate as it answers with the new network's identity configured.
  const reconfigured = async () => ({ ok: true, build: "fixture", chainIdentity: "e".repeat(64), warning: null } as const);
  assert.deepEqual(await shownDuringRun({ nodeDeployment: reconfigured }), { listed: [], state: "network-reset",
    page: "The network was reset. The index is being rebuilt.", green: false });
  assert.equal(lastRunStart(), 0);
  const stored = store.loadStoredCatalog().sellers.flatMap((entry) => entry.listings).map((entry) => entry.listingId);
  assert.ok(!stored.includes("old"), "nothing of the old network is stored any more");
  assert.equal(store.loadRegistrations().length, 1, "registrations are kept");
  assert.equal((await shown()).page, "2 txs behind chain");
});

/** The old list is still marked: it names the state, claims nothing, and its Listing is not handed out. */
async function stillMarked(): Promise<void> {
  assert.equal((await shown()).state, "other-network");
  assert.deepEqual(claims(await (await NAMED["api/dacs/listings/route.ts"]()).json()), []);
  assert.equal((await REFUSED["api/dacs/listings/[listingId]/[version]/route.ts"]()).status, 409);
}
const newIdentity = { ok: true, build: "fixture", chainIdentity: "e".repeat(64), warning: null } as const;

test("a run refused after the operator sets the new identity leaves the old list marked until a run completes", async (t) => {
  await checkedList();
  await otherNetwork();
  configure(t, newIdentity.chainIdentity);
  node.history.transfers(4);
  // The node passes the first look at the gate and cannot be read at the second.
  let looks = 0;
  await failedRun({ nodeDeployment: async () => {
    if (++looks > 1) throw new Error("fetch failed");
    return newIdentity;
  } });
  assert.equal(looks, 2);
  await stillMarked();
  await run({ nodeDeployment: async () => newIdentity });
  assert.equal((await shown()).state, "behind");
  assert.deepEqual(listedIds(), ["other"]);
});

test("a list with no recorded chain stays marked through failed runs on the new identity", async (t) => {
  await checkedList();
  asSavedByAnEarlierRelease();
  db.exec("DELETE FROM kv_state WHERE key = 'catalog-chain'");
  await otherNetwork();
  configure(t, newIdentity.chainIdentity);
  node.history.transfers(4);
  node.history.historyReply = ({ limit }) => limit === 1 ? undefined : new Response("", { status: 503 });
  for (const attempt of ["first", "second"]) {
    assert.match(await failedRun({ nodeDeployment: async () => newIdentity }), /chain scan failed/, attempt);
    await stillMarked();
  }
  node.history.historyReply = undefined;
  await run({ nodeDeployment: async () => newIdentity });
  assert.equal((await shown()).state, "behind");
  assert.deepEqual(listedIds(), ["other"]);
});

/** Configure `identity` for the rest of the test. */
function configure(t: TestContext, identity: string): void {
  const earlier = process.env.DEMOS_CHAIN_IDENTITY;
  process.env.DEMOS_CHAIN_IDENTITY = identity;
  t.after(() => {
    if (earlier === undefined) delete process.env.DEMOS_CHAIN_IDENTITY;
    else process.env.DEMOS_CHAIN_IDENTITY = earlier;
  });
}

test("a list is marked as soon as another network is configured, also when no run saw the change, until a run completes", async (t) => {
  await checkedList();
  configure(t, newIdentity.chainIdentity);
  node.history = newNetwork("other");
  node.history.chainIdentity = newIdentity.chainIdentity;
  node.history.create(historyListing("other"));
  node.history.transfers(4);
  await stillMarked();
  // The node passes the first look at the gate and cannot be read at the second.
  let looks = 0;
  await failedRun({ nodeDeployment: async () => {
    if (++looks > 1) throw new Error("fetch failed");
    return newIdentity;
  } });
  await stillMarked();
  await run();
  assert.deepEqual(store.catalogHold(), { rebuilding: false, otherNetwork: false });
  assert.equal((await shown()).state, "behind");
  assert.deepEqual(listedIds(), ["other"]);
});

for (const [name, prepare] of [
  ["a list with no recorded chain", (t) => {
    db.exec("DELETE FROM kv_state WHERE key = 'catalog-chain'");
    configure(t, newIdentity.chainIdentity);
  }],
  ["a list of the configured network", (t) => configure(t, ` ${node.history.chainIdentity.toUpperCase()} `)],
] as const satisfies ReadonlyArray<readonly [string, (t: TestContext) => void]>) {
  test(`the configured network alone does not mark ${name}`, async (t) => {
    await checkedList();
    const before = await shown();
    prepare(t);
    assert.deepEqual(store.catalogHold(), { rebuilding: false, otherNetwork: false });
    assert.deepEqual(await shown(), before);
    assert.deepEqual(listedIds(), ["old"]);
    assert.equal((await REFUSED["api/dacs/listings/[listingId]/[version]/route.ts"]()).status, 200);
  });
}

test("before a first list exists a passed gate is recorded whatever chain an earlier run was on", async () => {
  emptyIndex();
  store.invalidateCatalogChain("d".repeat(64));
  node.history.create(historyListing("old"));
  node.history.transfers(4);
  let looks = 0;
  await failedRun({ nodeDeployment: () => {
    if (++looks > 1) throw new Error("fetch failed");
    return standInGate();
  } });
  assert.deepEqual(db.prepare("SELECT network FROM scan_runs").all(), [{ network: "configured" }]);
});

test("the refused run saves the state, and a new process reads it", async () => {
  await checkedList();
  await otherNetwork();
  const page = await shown();
  assert.equal(page.state, "other-network");
  assert.match(page.page, MESSAGE);
  assert.equal(page.green, false);
  const restarted = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    "const { listNotice } = await import('./src/catalog/listState.ts'); console.log(JSON.stringify(listNotice()));"],
  { encoding: "utf8", cwd: new URL("..", import.meta.url).pathname });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.deepEqual(JSON.parse(restarted.stdout), { listState: "other-network", listMessage: page.page });
});

test("a refused startup check saves the state only when the node named another network", async () => {
  await checkedList();
  const refusal = { ok: false, reason: "refused" } as const;
  await failedRun({ startupCheck: async () => refusal });
  assert.equal((await shown()).state, "update-failed");
  await failedRun({ startupCheck: async () => ({ ...refusal, otherNetwork: true }) });
  assert.equal((await shown()).state, "other-network");
});

test("a node that changes its network while the saved block is read is another network, not a reset", async () => {
  await checkedList();
  const position = store.loadScanState().lastSeenTxId;
  node.history.blockReplies.set(CreateHistory.blockOf(position), () => {
    node.history.chainIdentity = "e".repeat(64);
    return node.history.confirmedBlock(position, { hash: "f".repeat(64) });
  });
  assert.match(await failedRun(), /the served chain changed during the pass: WRONG_CHAIN/);
  assert.equal((await shown()).state, "other-network");
  assert.equal(store.loadScanState().lastSeenTxId, position);
  assert.equal(store.loadCatalog().sellers.length, 1, "the list stays readable");
});

test("a node that cannot be read is not another network, and does not end that state either", async () => {
  await checkedList();
  const unreadable = () => new Response("", { status: 503 });
  node.history.blockReplies.set(1, unreadable);
  await failedRun();
  assert.equal((await shown()).state, "update-failed");
  await otherNetwork();
  node.history.blockReplies.set(1, unreadable);
  await failedRun();
  assert.equal((await shown()).state, "other-network");
  await failedRun({ nodeDeployment: standInGate });
  assert.equal((await shown()).state, "update-failed", "a run that passes the gate ends it, even when it fails later");
});

const RESET_MESSAGE = "The network was reset. The index is being rebuilt.";
/** A reset of the configured network whose rebuild fails on its first full page. */
async function interruptedRebuild(): Promise<void> {
  await checkedList();
  node.history = newNetwork("second");
  node.history.create(historyListing("new"));
  node.history.transfers(20);
  let pages = 0;
  node.history.historyReply = () => ++pages > 1 ? new Response("", { status: 503 }) : undefined;
  await failedRun();
}

test("after a reset no page or API answers from the old list until a run completes", async () => {
  await interruptedRebuild();
  const page = await (await NAMED["api/dacs/listings/route.ts"]()).json();
  assert.deepEqual([page.listings, page.listMessage], [[], RESET_MESSAGE]);
  for (const get of [NAMED["api/dacs/sellers/[primaryClaimRef]/route.ts"], REFUSED["api/dacs/listings/[listingId]/[version]/route.ts"],
    REFUSED["api/dacs/inspect-service/[listingId]/[version]/route.ts"], REFUSED["api/dacs/wellknown-files/route.ts"]]) {
    const reply = await get();
    assert.equal(reply.status, 404);
    assert.equal((await reply.json()).listMessage, RESET_MESSAGE);
  }
  for (const [path, render] of Object.entries(PAGES)) {
    const shownText = text(await render());
    assert.ok(shownText.includes(RESET_MESSAGE), path);
    assert.doesNotMatch(shownText, /Kit market report/, path);
  }
  assert.ok(sitemap().every(({ url }) => !/\/(service|seller)\//.test(url)));
  node.history.historyReply = undefined;
  await run();
  assert.deepEqual(listedIds(), ["new"]);
});

test("a list hidden by a reset stays hidden while the node serves another network", async () => {
  await interruptedRebuild();
  assert.equal((await shown()).state, "network-reset");
  await otherNetwork();
  assert.deepEqual(await shown(), { state: "network-reset", page: RESET_MESSAGE, green: false });
  assert.deepEqual(listedIds(), []);
});
