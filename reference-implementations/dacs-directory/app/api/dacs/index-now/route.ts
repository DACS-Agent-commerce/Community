import { directoryJson } from "@/src/catalog/networkResponse";
/**
 * POST /api/dacs/index-now { claim } — index one registration immediately
 * (fresh publishes shouldn't wait for the next timer pass). Full chain
 * verification and the same chain gate as the batch path. It runs no crawl;
 * saved publisher-signed declarations and owner evidence still apply.
 */
import { NextRequest } from "next/server";
import { scanStateCurrent, servedCatalogChain, servedChainUnchanged } from "@/src/catalog/chainGate";
import { indexRegistration } from "@/src/catalog/indexer";
import { mergeRefreshListingAnchors } from "@/src/catalog/listingVersions";
import { ownerSignedRegistration } from "@/src/catalog/registrationSig";
import { NETWORK_RESET_MESSAGE } from "@/src/catalog/listState";
import { checkSavedBlock } from "@/src/catalog/savedBlock";
import { readChainTip } from "@/src/catalog/scan";
import { requireAdmin, readRequestJson } from "@/src/catalog/security";
import { openChainReadWindow, commitChainReadWindow, revertChainReadWindow, loadStoredCatalog, loadRegistrations, loadScanState, loadCatalogChain, invalidateCatalogChain, publishCatalogChain, resetCatalogChain, withDataLock } from "@/src/catalog/store";

export async function POST(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const input = await readRequestJson(req);
  if (!input.ok) return input.response;
  const body = input.value as { claim?: string } | null;
  const claim = body?.claim?.trim();
  if (!claim) return directoryJson({ error: "need { claim }" }, { status: 400 });
  const reg = loadRegistrations().find((r) => r.primaryClaim === claim);
  if (!reg) return directoryJson({ error: "no registration for that claim" }, { status: 404 });

  return withDataLock("reindex", async () => {
    revertChainReadWindow();
    const served = await servedCatalogChain();
    if (!served.ok) return directoryJson({ error: `catalog not updated: ${served.cause}` }, { status: served.status });
    // Until a complete pass on this chain has been scanned, older withdrawals may be missing:
    // another recorded chain, a legacy or reset state, an unfinished replay, an old schema.
    const state = loadScanState();
    if (!scanStateCurrent(state, served.chainIdentity, loadCatalogChain())) {
      return directoryJson({ error: "catalog not updated: no complete reindex on this chain yet; run a full reindex first" },
        { status: 409 });
    }
    const newest = await readChainTip().catch(() => null);
    const checkHistory = async (beforePublish: boolean) => {
      const verdict = state.chainBlock && await checkSavedBlock(state.chainBlock, newest, served.firstBlockHash);
      if (beforePublish || verdict?.kind === "reset") {
        const unchanged = await servedChainUnchanged(served.chainIdentity);
        if (!unchanged.ok) {
          return directoryJson({ error: `catalog not updated: ${unchanged.cause}` }, { status: unchanged.status });
        }
      }
      if (verdict?.kind === "unknown") {
        return directoryJson({ error: `catalog not updated: ${verdict.reason}` }, { status: 503 });
      }
      if (verdict?.kind === "reset") {
        revertChainReadWindow();
        resetCatalogChain(served.chainIdentity, false, beforePublish ? null : newest?.id ?? null);
        return directoryJson({ error: `catalog not updated: ${NETWORK_RESET_MESSAGE} Run a full reindex.` }, { status: 409 });
      }
    };
    const refusal = await checkHistory(false);
    if (refusal) return refusal;
    const catalog = loadStoredCatalog();
    const prior = catalog.sellers.find((s) => s.primaryClaim === claim);
    invalidateCatalogChain(served.chainIdentity);
    openChainReadWindow();
    try {
      const working = { ...reg, listingAnchors: [...reg.listingAnchors], ownerSigned: await ownerSignedRegistration(reg) };
      mergeRefreshListingAnchors(working, state.listings, prior);
      const record = await indexRegistration(working, prior);
      const changed = await checkHistory(true);
      if (changed) return changed;
      const i = catalog.sellers.findIndex((s) => s.primaryClaim === claim);
      if (i >= 0) catalog.sellers[i] = record;
      else catalog.sellers.push(record);
      catalog.generatedAt = Date.now();
      commitChainReadWindow(() => publishCatalogChain(catalog, state, served.chainIdentity));
      return directoryJson({
        ok: true,
        nodeBuildWarning: served.warning,
        listings: record.listings.length,
        verifiedDeals: record.deals.filter((d) => d.refsVerified).length,
      });
    } finally {
      revertChainReadWindow();
    }
  });
}
