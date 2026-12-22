import type { MetadataRoute } from "next";
import { directoryBaseUrl } from "@/src/catalog/publicUrl";
import { activeCatalogSellers, activeOffer } from "@/src/catalog/discovery";
import { listNotice } from "@/src/catalog/listState";
import { loadCatalog } from "@/src/catalog/store";

export const dynamic = "force-dynamic";

export default function sitemap(): MetadataRoute.Sitemap {
  const base = directoryBaseUrl();
  const catalog = loadCatalog();
  const modified = catalog.generatedAt ? new Date(catalog.generatedAt) : new Date();
  // A list from another network is still readable but not advertised.
  const sellers = listNotice(catalog) ? [] : catalog.sellers;
  const staticRoutes: MetadataRoute.Sitemap = [
    { url: base, lastModified: modified, changeFrequency: "hourly", priority: 1 },
    { url: `${base}/discover`, lastModified: modified, changeFrequency: "hourly", priority: 0.9 },
    { url: `${base}/how-it-works`, changeFrequency: "monthly", priority: 0.7 },
    { url: `${base}/verify`, changeFrequency: "monthly", priority: 0.6 },
    { url: `${base}/register`, changeFrequency: "monthly", priority: 0.6 },
  ];
  const sellerRoutes: MetadataRoute.Sitemap = activeCatalogSellers(sellers).map((seller) => ({
    url: `${base}/seller/${encodeURIComponent(seller.primaryClaim)}`,
    lastModified: new Date(seller.lastIndexedAt), changeFrequency: "daily", priority: 0.7,
  }));
  const serviceRoutes: MetadataRoute.Sitemap = sellers.flatMap((seller) => seller.listings
    // Match the discovery surface: revoked listings are visible on seller
    // history pages but are not advertised as destinations.
    .filter(activeOffer)
    .map((listing) => ({
    url: `${base}/service/${encodeURIComponent(seller.primaryClaim)}/${encodeURIComponent(listing.listingId)}/${listing.version}`,
    lastModified: new Date(listing.catalogObservedAt), changeFrequency: "daily" as const, priority: 0.8,
  })));
  return [...staticRoutes, ...serviceRoutes, ...sellerRoutes];
}
