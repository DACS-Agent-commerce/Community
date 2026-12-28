import { directoryJson } from "@/src/catalog/networkResponse";
/**
 * GET /api/dacs/derive?claim=<did>&serviceId=<id>
 * Resolves the catalog's logical→native binding, then re-reads the anchor and
 * verifies content hash, seller signature, and substrate owner. Native Demos
 * addresses include the write nonce and therefore cannot be recomputed from a
 * claim/service id alone.
 */
import { NextRequest } from "next/server";
import { readAnchorRecord } from "@/src/catalog/chain";
import { loadCatalog } from "@/src/catalog/store";
import { verifyIndexedListing } from "@/src/catalog/indexedListing";
import { listingTitle, ownerClaim } from "@/src/catalog/listingVerification";
import { listNotice, otherNetworkRefusal } from "@/src/catalog/listState";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const claim = q.get("claim")?.trim();
  const serviceId = q.get("serviceId")?.trim();
  if (!claim || !serviceId) {
    return directoryJson({ error: "need ?claim=&serviceId=" }, { status: 400 });
  }
  const refusal = otherNetworkRefusal();
  if (refusal) return refusal;
  const catalog = loadCatalog();
  const summary = catalog.sellers
    .find((s) => s.primaryClaim === claim)
    ?.listings.find((l) => l.listingId === serviceId);
  if (!summary) {
    return directoryJson({ found: false, valid: false, error: "listing binding is not indexed", ...listNotice(catalog) },
      { status: 404, headers: { "cache-control": "no-store" } });
  }
  const address = summary.anchor.locator;
  const anchored = await readAnchorRecord(address);
  const verified = anchored ? await verifyIndexedListing(anchored, address) : null;
  const valid = !!verified && verified.contentHash === summary.contentHash && ownerClaim(anchored?.owner) === claim.toLowerCase();
  return directoryJson({
    address,
    found: !!anchored,
    valid,
    ownedByClaim: valid,
    title: valid && verified ? listingTitle(verified) : null,
  });
}
