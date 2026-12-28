/**
 * What the public list may be called right now. Only this module decides it: the status answer, every page and
 * every API that shows the list ask here. All times are the index's own, written out in UTC.
 */
import type { LIST_STATES } from "./contracts.js";
import { directoryJson } from "./networkResponse.js";
import { SCAN_STATE_SCHEMA_VERSION } from "./scanState.js";
import { catalogHold, lastEndedRun, loadCatalog, loadScanState } from "./store.js";
import type { Catalog, ListingSummary } from "./types.js";

/** A list whose last complete run is older than this is called out of date, whatever the reason. */
export const LIST_UPDATE_LIMIT_MS = 30 * 60_000;

/** Shown while the list is hidden after a reset. */
export const NETWORK_RESET_MESSAGE = "The network was reset. The index is being rebuilt.";

/** The state of the public list and the message that goes with it; the message is empty before the first index. */
export interface ListStatus { listState: (typeof LIST_STATES)[number]; listMessage: string }

const updatedAt = (catalog: Catalog): string => {
  const at = new Date(catalog.scanProgress?.lastSuccessfulFullScanAt ?? catalog.generatedAt).toISOString();
  return `updated at ${at.slice(0, 10)} ${at.slice(11, 16)} UTC.`;
};

/** Explain a reset, a network change or withheld pre-upgrade summaries before showing a timestamp. */
export function listNotice(catalog: Catalog = loadCatalog()): ListStatus | null {
  const { rebuilding, otherNetwork, awaitingAdmissionReplay } = catalogHold();
  if (rebuilding) return { listState: "network-reset", listMessage: NETWORK_RESET_MESSAGE };
  if (!otherNetwork && awaitingAdmissionReplay) return { listState: "not-indexed",
    listMessage: "The first full read of chain history after the upgrade is under way. Active Listings are withheld until it finishes." };
  if (!otherNetwork || catalog.generatedAt === 0) return null;
  return { listState: "other-network",
    listMessage: `The network has changed. This list is from the previous network, last ${updatedAt(catalog)}` };
}

/** The state of the public list, given the node's newest transaction id (null when it could not be read). */
export function listStatus(newestTxId: number | null, now: number = Date.now()): ListStatus {
  const catalog = loadCatalog();
  const notice = listNotice(catalog);
  if (notice) return notice;
  if (catalog.generatedAt === 0) return { listState: "not-indexed", listMessage: "" };
  const { schemaVersion, lastSeenTxId } = loadScanState();
  const completedAt = catalog.scanProgress?.lastSuccessfulFullScanAt ?? 0;
  const old = { listMessage: `Last ${updatedAt(catalog)}` };
  if (now - completedAt > LIST_UPDATE_LIMIT_MS) return { listState: "out-of-date", ...old };
  if (schemaVersion !== SCAN_STATE_SCHEMA_VERSION || lastEndedRun()?.status !== "complete" ||
      (newestTxId !== null && newestTxId < lastSeenTxId)) return { listState: "update-failed", ...old };
  if (newestTxId === null) {
    return { listState: "tip-unknown", listMessage: `chain tip unknown · synced to tx ${lastSeenTxId.toLocaleString("en-US")}` };
  }
  const behind = newestTxId - lastSeenTxId;
  return behind === 0 ? { listState: "in-sync", listMessage: "in sync with chain" }
    : { listState: "behind", listMessage: `${behind.toLocaleString("en-US")} tx${behind === 1 ? "" : "s"} behind chain` };
}

/**
 * The refusal of a route that hands out one signed Listing, an artifact or the records to check a deal, or that
 * derives or inspects a Listing, while the list is from another network; null otherwise. No cache may keep it.
 */
export function otherNetworkRefusal(): Response | null {
  const notice = listNotice();
  return notice?.listState === "other-network"
    ? directoryJson({ error: notice.listMessage, ...notice }, { status: 409, headers: { "cache-control": "no-store" } })
    : null;
}

/** A Listing as an API answers it under `notice`: from another network it is not called active and has no inspection link. */
export function noticedListing(listing: ListingSummary, notice: ListStatus | null): Partial<ListingSummary> {
  if (notice?.listState !== "other-network") return listing;
  const { inspection: _inspection, status, ...rest } = listing;
  return status === "active" ? rest : { ...rest, status };
}

/**
 * Why the last run failed, only when it met DACS_SCAN_MAX_TXS: that reason is fixed text and names the setting.
 * Any other reason can carry a node's own words and stays with the operator.
 */
export function scanLimitReason(): string | undefined {
  return lastEndedRun()?.error?.match(/^chain scan hit DACS_SCAN_MAX_TXS=\d+ before reaching its cursor; increase the limit so the catalog cannot skip history$/)?.[0];
}
