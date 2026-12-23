import { directoryJson } from "@/src/catalog/networkResponse";
/**
 * GET /api/dacs/listings — §6.3.6 catalog search endpoint.
 * Normative filters plus q/profile directory extensions.
 */

import { catalogScanProgress } from "@/src/catalog/freshness";
import { NextRequest } from "next/server";
import { discoveryListing, primaryClaimMatches, sellerIdentity } from "@/src/catalog/discovery";
import { listNotice, noticedListing } from "@/src/catalog/listState";
import { loadCatalog } from "@/src/catalog/store";
import { parsePagination } from "@/src/catalog/pagination";
import { catalogJson, claimQuery } from "@/src/catalog/http";
import { requestBaseUrl } from "@/src/catalog/publicUrl";
import { withDirectoryInspectionAffordance } from "@/src/catalog/inspection";
import { artifactProfiles } from "@/src/catalog/contracts";
import { unavailableMetricQuery } from "@/src/catalog/testnetMetricPolicy";
import { canonicalPlainDecimal, scaledDecimals } from "@/src/catalog/decimal";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const unavailableQuery = unavailableMetricQuery(q);
  if (unavailableQuery) {
    return directoryJson({ error: unavailableQuery }, { status: 400 });
  }
  const category = q.get("category");
  const rail = q.get("rail");
  const tags = q.getAll("tag");
  const credential = q.get("credential");
  const claimFilter = claimQuery(q.get("primaryClaim"), "primaryClaim");
  if ("refused" in claimFilter) return claimFilter.refused;
  const primaryClaim = claimFilter.value;
  const priceMaxParam = q.get("priceMax");
  // Same grammar as the SDK's canonicalizeDecimal; canonicalized once, before filtering.
  const priceMax = priceMaxParam === null ? null : canonicalPlainDecimal(priceMaxParam);
  const query = q.get("q")?.trim().toLowerCase();
  const profile = q.get("profile");
  const identityTier = q.get("identityTier");
  // DACS-1 §6.3.6 priceMax is a decimal, compared exactly with the decimal-string priceHint.
  if (priceMaxParam !== null && (priceMax === null || !scaledDecimals([priceMax]))) {
    return directoryJson({ error: "priceMax is outside its allowed range" }, { status: 400 });
  }
  if (profile && !(artifactProfiles as readonly string[]).includes(profile)) {
    return directoryJson({ error: "unsupported artifact profile" }, { status: 400 });
  }
  if (identityTier && !["institutional", "verified", "self-declared"].includes(identityTier)) {
    return directoryJson({ error: "unsupported identityTier" }, { status: 400 });
  }
  const pagination = parsePagination(q.get("limit"), q.get("cursor"));
  if (!pagination.ok) {
    return directoryJson({ error: pagination.error }, { status: 400 });
  }
  const { limit, cursor } = pagination;

  const catalog = loadCatalog();
  // Machine discovery retains authenticated withdrawal tombstones. A summary's
  // primaryClaim keeps its exact presentedBy, so seller filters and links use
  // the canonical key of the seller record that holds it.
  const all = catalog.sellers
    .filter((seller) => (!identityTier || (seller.identityTier ?? "self-declared") === identityTier) &&
      (!primaryClaim || primaryClaimMatches(seller.primaryClaim, sellerIdentity(primaryClaim))))
    .flatMap((seller) => seller.listings.filter(discoveryListing).map((listing) => ({ listing, identity: seller.primaryClaim })));
  const filtered = all.filter(({ listing: l }) => {
    if (category && l.offering.category !== category && !l.offering.category.startsWith(category + ".")) return false;
    if (rail && !(l.offering.rails ?? []).includes(rail)) return false;
    if (profile && l.artifactProfile !== profile) return false;
    if (credential) {
      const required = Array.isArray(l.buyerRequirement?.required)
        ? l.buyerRequirement.required as Array<Record<string, unknown>> : [];
      if (!required.some((item) => item.scheme === credential)) return false;
    }
    if (priceMax !== null) {
      const scaled = scaledDecimals([l.pricing.priceHint, priceMax]);
      if (!scaled || scaled.units[0] > scaled.units[1]) return false;
    }
    if (tags.length && !tags.every((t) => l.offering.tags.includes(t))) return false;
    if (query) {
      const search = [l.offering.title, l.offering.description ?? "", l.offering.category, ...l.offering.tags,
        ...(l.offering.rails ?? []), ...(l.offering.delivery ?? []),
        ...(l.offering.negotiation ?? []), l.pricing.kind ?? "", l.seller.displayName].join(" ").toLowerCase().replaceAll("-", " ");
      if (!search.includes(query.replaceAll("-", " "))) return false;
    }
    return true;
  });
  const origin = requestBaseUrl(req);
  const notice = listNotice(catalog);
  const page = filtered
    .slice(cursor, cursor + limit)
    .map(({ listing, identity }) => noticedListing(withDirectoryInspectionAffordance(listing, identity), notice));
  const body = {
    ...notice,
    listings: page,
    scanProgress: catalogScanProgress(catalog),
    cursor: cursor + limit < filtered.length ? String(cursor + limit) : undefined,
    total: filtered.length,
  };
  const self = new URL(`${req.nextUrl.pathname}${req.nextUrl.search}`, origin);
  const links = [
    { href: self.toString(), rel: "self", type: "application/json" },
    { href: `${origin}/schemas/listing-summary.v2.schema.json`, rel: "describedby", type: "application/schema+json" },
  ];
  if (body.cursor) {
    const next = new URL(self);
    next.searchParams.set("cursor", body.cursor);
    links.push({ href: next.toString(), rel: "next", type: "application/json" });
  }
  return catalogJson(req, body, { links, lastModified: catalog.generatedAt, ...(notice && { cacheControl: "no-store" }) });
}
