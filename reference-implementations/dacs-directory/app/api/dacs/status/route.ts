import { directoryJson } from "@/src/catalog/networkResponse";
import { demosRpc } from "@/src/catalog/rig";
import { storageResponseJson } from "@/src/catalog/artifactLimits";
/**
 * GET /api/dacs/status — catalog freshness vs the chain.
 * The catalog is a cache (§6.3.6); this reports how stale it is: the scan
 * cursor, the chain's latest tx id (live nodeCall), and when the catalog
 * was last generated.
 */

import { catalogScanProgress } from "@/src/catalog/freshness";
import { listStatus, scanLimitReason } from "@/src/catalog/listState";
import { NextRequest } from "next/server";
import { indexerDiagnostics, loadCatalog, loadScanState, readCatalogSnapshot } from "@/src/catalog/store";
import {
  cursorProgressDiagnostics,
  parseStatusDiagnosticsQuery,
} from "@/src/catalog/statusDiagnostics";
import { chainResetRequired, chainResetThreshold, cursorAheadBy } from "@/src/catalog/chainContinuity";
import { finalityRule, isTipId, readTipObservation, settledFromTip, tipUnchangedMs } from "@/src/catalog/scanFinality";

const RPC = demosRpc();

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const diagnosticsQuery = parseStatusDiagnosticsQuery(req.nextUrl.searchParams);
  if (!diagnosticsQuery.ok) {
    return directoryJson({ error: diagnosticsQuery.error }, { status: 400 });
  }
  const rule = finalityRule();
  let observedTip: number | "empty" | null = null;
  try {
    const res = await fetch(RPC + "/", { redirect: "error",
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
      body: JSON.stringify({
        method: "nodeCall",
        params: [{
          type: "nodeCall", message: "getTransactions",
          sender: null, receiver: null, timestamp: null,
          data: { start: "latest", limit: 1 }, extra: "",
        }],
      }),
    });
    const json = (await storageResponseJson(res)) as { result?: number; response?: Array<{ id?: number } | null> };
    const row = json?.result === 200 && Array.isArray(json.response) ? json.response[0] : undefined;
    const id = typeof row === "object" && row !== null ? row.id : undefined;
    if (isTipId(id)) observedTip = id;
    else if (json?.result === 200 && Array.isArray(json.response) && !json.response.length) {
      observedTip = "empty";
    }
  } catch {
    /* node unreachable — report lag as unknown */
  }

  // A run can finish or reset the catalog while the tip request is in flight.
  const { catalog, scan, chainLatestTx, status, lastRunReason, indexer } = readCatalogSnapshot(() => {
    const scan = loadScanState();
    const emptyChain = scan.lastSeenTxId === 0 && scan.lastChainTip === 0 && scan.chainBlock && !scan.tipObservation;
    const chainLatestTx = observedTip === "empty" ? (emptyChain ? 0 : null) : observedTip;
    return {
      catalog: loadCatalog(), scan, chainLatestTx, status: listStatus(chainLatestTx),
      lastRunReason: scanLimitReason(),
      indexer: indexerDiagnostics({
        deadLetterLimit: diagnosticsQuery.deadLetterLimit,
        deadLetterLocator: diagnosticsQuery.deadLetterLocator,
      }),
    };
  });
  const resetThreshold = chainResetThreshold();
  const aheadBy = chainLatestTx !== null ? cursorAheadBy(scan, chainLatestTx) : null;
  const unchangedMs = chainLatestTx !== null ? tipUnchangedMs(scan.tipObservation, chainLatestTx) : 0;
  const settled = chainLatestTx !== null ? settledFromTip(chainLatestTx, rule, unchangedMs) : null;
  const observation = chainLatestTx !== null && unchangedMs > 0 ? readTipObservation(scan.tipObservation) : null;
  const finalAfter = chainLatestTx !== null && observation !== null && unchangedMs >= rule.seconds * 1_000
    ? { aboveId: Math.max(0, chainLatestTx - rule.depth), atMs: observation.since + rule.seconds * 1_000 }
    : undefined;
  const cursorProgress = cursorProgressDiagnostics(scan, settled, Date.now(), undefined, finalAfter);
  const heldListingCreates = (scan.rigCreateProgress?.owed ?? scan.rigCreatesOwed)?.length;
  return directoryJson({
    ...status,
    ...(heldListingCreates && { heldListingCreates }),
    lastRunReason,
    generatedAt: catalog.generatedAt,
    scanProgress: catalogScanProgress(catalog),
    legacyVetUnsupportedDeals: catalog.sellers.reduce((count, seller) => count + (seller.deals ?? []).filter(
      (deal) => deal.verificationLimitation === "legacy-vet-unsupported",
    ).length, 0),
    syncedToTx: scan.lastSeenTxId,
    chainLatestTx,
    settledTip: settled,
    txsBehind: chainLatestTx !== null ? Math.max(0, chainLatestTx - scan.lastSeenTxId) : null,
    cursorAheadBy: aheadBy,
    chainResetSuspected: chainLatestTx !== null
      ? chainResetRequired(scan, chainLatestTx, resetThreshold)
      : null,
    ...cursorProgress,
    // Rig only: CREATE checks saved by runs that stopped before the tip. They published nothing.
    ...(scan.rigCreateProgress?.creates && { catchingUp: { checkedThroughTx: scan.rigCreateProgress.throughTxId } }),
    indexer,
  });
}
