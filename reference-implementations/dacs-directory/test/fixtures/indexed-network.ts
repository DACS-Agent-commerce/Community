/**
 * The index and its public answers over an in-memory node, for tests that reset, restore or upgrade the
 * network. A test sets its network settings and data directory first and then imports this module.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import * as React from "react";

import { pinnedChainIdentity } from "../../src/catalog/nodeDeployment.js";
import type { ReindexOptions } from "../../src/catalog/reindexCore.js";

const { CreateHistory } = await import("./rig-create-history.js");
const { deriveStorageAddress } = await import("../../src/catalog/chain.js");
const { reindexAll } = await import("../../src/catalog/reindexCore.js");
const { CatalogStatusView } = await import("../../src/components/CatalogStatus.js");
const { GET: status } = await import("../../app/api/dacs/status/route.js");
export const store = await import("../../src/catalog/store.js");

const { renderToStaticMarkup } = createRequire(import.meta.url)("react-dom/server") as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};
Object.assign(globalThis, { React });

export const db = new Database(join(process.env.DACS_DIRECTORY_DATA!, "directory.sqlite"));

/** A new network with no transactions; `name` gives its blocks their own hashes. */
export function newNetwork(name: string, firstBlock = name): InstanceType<typeof CreateHistory> {
  const history = new CreateHistory(deriveStorageAddress);
  history.network = name;
  history.firstBlock = firstBlock;
  return history;
}

/** The node every request goes to. Replace `history` to point it at another network. */
export const node = { history: newNetwork("first") };
mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => node.history.fetch(input, init));

/** Start from an empty index on `history`. */
export function emptyIndex(history = newNetwork("first")): void {
  node.history = history;
  for (const name of ["DACS_SCAN_MAX_TXS", "DACS_SCAN_REPLAY_DEPTH", "DACS_SCAN_RESET_THRESHOLD"]) delete process.env[name];
  store.saveRegistrations([]);
  db.exec("DELETE FROM kv_state WHERE key IN ('catalog', 'scan-state', 'catalog-chain'); DELETE FROM scan_runs;" +
    "DELETE FROM artifacts; DELETE FROM revocation_candidates");
}

/** A gate that always passes, so only the index's own checks can notice a reset. */
export const standInGate: NonNullable<ReindexOptions["nodeDeployment"]> =
  async () => ({ ok: true, build: "fixture", chainIdentity: pinnedChainIdentity(), warning: null });

export const run = (options: ReindexOptions = {}) =>
  reindexAll({ log: () => {}, resolveIdentities: async () => ({}), ...options });

/** Why a run failed; throws when it did not. */
export async function failedRun(options?: ReindexOptions): Promise<string> {
  try { await run(options); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("the run completed");
}

/**
 * Run until `point` is reached and leave the run there for good, as a killed process would. `arm` receives
 * the point and puts it where the run must die.
 */
export async function killAt(arm: (point: () => Promise<never>) => ReindexOptions | void): Promise<void> {
  await new Promise<void>((reached, failed) => {
    const options = arm(() => { reached(); return new Promise<never>(() => {}); }) ?? {};
    run(options).then(() => failed(new Error("the run finished before the crash point")), failed);
  });
}

/** Ids of the Listings the public list offers, in name order. */
export const listedIds = (): string[] => store.loadCatalog().sellers.flatMap((seller) => seller.listings)
  .filter((listing) => listing.status === "active").map((listing) => listing.listingId).sort();

/** The status answer as a client gets it. */
export const statusBody = async () =>
  (await status(new NextRequest("https://directory.test/api/dacs/status"))).json();

/** The page's whole message for a list that is not updated. */
export const LAST_UPDATED = /^Last updated at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/;

/** The state the status answer names and what the page shows for it, without the freshness detail. */
export async function shown(): Promise<{ state: string; page: string; green: boolean }> {
  const body = await statusBody();
  const markup = renderToStaticMarkup(React.createElement(CatalogStatusView, { status: body }));
  return { state: body.listState, page: markup.replace(/<[^>]*>/g, "").trim(), green: /sync-chip ok/.test(markup) };
}

/** What the public list and the page show while a complete run is still reading history. */
export async function shownDuringRun(options?: ReindexOptions): Promise<{ listed: string[] } & Awaited<ReturnType<typeof shown>>> {
  const seen: Array<Awaited<ReturnType<typeof shownDuringRun>>> = [];
  // The newest transaction alone is asked for with a limit of one; the first full page belongs to the read.
  node.history.historyReply = async ({ limit }) => {
    if (limit > 1 && seen.length === 0) seen.push({ listed: listedIds(), ...await shown() });
    return undefined;
  };
  await run(options);
  node.history.historyReply = undefined;
  return seen[0];
}

/** The first transaction the newest run read from: 0 for a full read. */
export const lastRunStart = (): number =>
  (db.prepare("SELECT from_tx FROM scan_runs ORDER BY id DESC LIMIT 1").get() as { from_tx: number }).from_tx;

/** Turn the saved position into one an earlier release saved: an old schema version and no block. */
export function asSavedByAnEarlierRelease(): void {
  const { chainBlock: _block, ...state } = store.loadScanState();
  store.saveScanState({ ...state, schemaVersion: 10 });
  db.exec("UPDATE kv_state SET value_json = json_set(value_json, '$.readySchema', 10) WHERE key = 'catalog-chain'");
}
