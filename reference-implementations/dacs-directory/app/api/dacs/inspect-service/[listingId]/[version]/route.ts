import { directoryJson } from "@/src/catalog/networkResponse";
/** GET /api/dacs/inspect-service/{listingId}/{version} — verifier-ready Directory profile envelope. */
import { NextRequest } from "next/server";
import { sellerIdentity } from "@/src/catalog/discovery";
import { catalogJson, claimQuery } from "@/src/catalog/http";
import {
  buildDirectoryServiceInspectionEnvelope,
  listingJsonPath,
  servicePath,
} from "@/src/catalog/inspection";
import { listNotice, otherNetworkRefusal } from "@/src/catalog/listState";
import { requestBaseUrl } from "@/src/catalog/publicUrl";
import { loadCatalog } from "@/src/catalog/store";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ listingId: string; version: string }> },
) {
  const { listingId, version } = await params;
  const sellerQuery = claimQuery(req.nextUrl.searchParams.get("seller"), "seller");
  if ("refused" in sellerQuery) return sellerQuery.refused;
  const requestedSeller = sellerQuery.value?.trim();
  if (!requestedSeller) {
    return directoryJson({ error: "seller is required" }, { status: 400 });
  }
  const refusal = otherNetworkRefusal();
  if (refusal) return refusal;
  const catalog = loadCatalog();
  const hit = catalog
    .sellers.flatMap((s) => s.listings)
    .find((l) => l.listingId === listingId && String(l.version) === version && sellerIdentity(l.seller.primaryClaim) === sellerIdentity(requestedSeller));
  if (!hit) return directoryJson({ error: "listing not found", ...listNotice(catalog) }, { status: 404 });

  const origin = requestBaseUrl(req);
  const envelope = buildDirectoryServiceInspectionEnvelope(origin, hit);
  return catalogJson(req, envelope, {
    lastModified: hit.catalogObservedAt,
    links: [
      { href: envelope.source.url, rel: "self", type: "application/json" },
      { href: `${origin}${listingJsonPath(hit)}`, rel: "item", type: "application/json" },
      { href: `${origin}${servicePath(hit)}`, rel: "alternate", type: "text/html" },
    ],
  });
}
