"use client";
/**
 * Catalog-freshness chip — the state of the public list (a cache, §6.3.6) in the
 * status answer's own words. Reindexing is an authenticated operational action,
 * never a public UI side effect. Green only when the list is in sync with the chain.
 */
import { useEffect, useState } from "react";
import { DEAD_LETTER_MAX_LIMIT } from "../catalog/statusDiagnostics.js";

/** The public listing-rejection part of a status reply. */
export interface ListingRejectionDiagnostics {
  total: number;
  publicTotal: number;
  items: Array<{
    locator: string;
    listingId?: string;
    listingVersion?: number;
    code: string;
    message: string;
    guidance: string;
    publicNotice: boolean;
  }>;
}

export interface Status {
  listState: string;
  listMessage: string;
  heldListingCreates?: number;
  syncedToTx: number;
  chainLatestTx: number | null;
  indexer?: {
    lastRun?: { status: "running" | "complete" | "failed"; chain_tip?: number | null } | null;
    listingRejectionDiagnostics?: ListingRejectionDiagnostics;
  };
}

/** Render unresolved authenticated pointer failures and the total when the reply lists fewer. */
export function ListingRejectionNotice({ rejected }: { rejected: ListingRejectionDiagnostics }) {
  const notices = rejected.items.filter((item) => item.publicNotice);
  if (rejected.publicTotal === 0) return null;
  return (
    <details className="listing-rejection-notice">
      <summary>{rejected.publicTotal.toLocaleString()} listing pointer{rejected.publicTotal === 1 ? "" : "s"} could not be indexed</summary>
      <p>Unresolved diagnostics may be retained from an earlier indexing pass for owner-signed registrations and publisher-authenticated hash declarations. Check the registration's storage pointers and the content hashes your discovery index declares, then submit a signed update. Historical versions remain immutable and do not require seller action.</p>
      <ul>
        {notices.map((item, index) => (
          // Two registrations can share a pointer, and the reply omits their claims.
          <li key={`${index}:${item.locator}:${item.code}`}>
            <strong>{item.listingId ?? item.locator}{item.listingVersion ? ` · version ${item.listingVersion}` : ""}</strong>
            <span>{item.message}</span>
            <span>{item.guidance}</span>
            <code>{item.code}</code>
          </li>
        ))}
      </ul>
      {notices.length < rejected.publicTotal && (
        <p className="listing-rejection-truncated">
          Showing {notices.length.toLocaleString()} of {rejected.publicTotal.toLocaleString()}.{" "}
          <a href={`/api/dacs/status?deadLetterLimit=${DEAD_LETTER_MAX_LIMIT}`}>List up to {DEAD_LETTER_MAX_LIMIT}</a>, or look up one
          pointer with <code>?locator=</code>.
        </p>
      )}
    </details>
  );
}

export default function CatalogStatus() {
  const [status, setStatus] = useState<Status | null>(null);

  const load = () =>
    fetch("/api/dacs/status")
      .then((r) => r.json())
      .then((s: Status) => setStatus(s))
      .catch(() => {});

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);

  return status && <CatalogStatusView status={status} />;
}

/** The list's state and message as the status answer gives them, and public listing notices even before the first index. */
export function CatalogStatusView({ status }: { status: Status }) {
  const rejected = status.indexer?.listingRejectionDiagnostics;
  const notice = rejected && rejected.publicTotal > 0 ? <ListingRejectionNotice rejected={rejected} /> : null;
  const count = status.heldListingCreates;
  const held = count ? <span className="sync-chip warn" role="status">
    {count} Listing CREATE{count === 1 ? "" : "s"} held pending block confirmation
  </span> : null;
  if (!status.listMessage) return notice || held ? <div className="catalog-status">{held}{notice}</div> : null;
  const cls = status.listState === "in-sync" ? "ok" : status.listState === "tip-unknown" ? "" : "warn";

  return (
    <div className="catalog-status">
      <span
        className={`sync-chip ${cls}`}
        role="status"
        aria-live="polite"
        title={`Catalog scan cursor: tx ${status.syncedToTx.toLocaleString()}${
          status.chainLatestTx !== null ? ` · chain tip: tx ${status.chainLatestTx.toLocaleString()}` : " · chain tip: unknown"
        }${status.indexer?.lastRun ? ` · last scan tip: ${status.indexer.lastRun.chain_tip == null
          ? "unknown" : `tx ${status.indexer.lastRun.chain_tip.toLocaleString()}`}` : ""
        }. The catalog is a cache of chain state and is refreshed by the operator.`}
      >
        <span className="sync-dot" />
        {status.listMessage}
      </span>
      {held}
      {notice}
    </div>
  );
}
