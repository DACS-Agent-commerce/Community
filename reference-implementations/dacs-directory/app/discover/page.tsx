import DirectoryExplorer from "@/src/components/DirectoryExplorer";
import CatalogStatus from "@/src/components/CatalogStatus";
import ListNotice from "@/src/components/ListNotice";
import { listNotice } from "@/src/catalog/listState";
import { loadCatalog } from "@/src/catalog/store";
import { CHECKED_BUNDLES_LABEL } from "@/src/catalog/testnetMetricPolicy";
import { activeCatalogListings, activeCatalogSellers } from "@/src/catalog/discovery";
import { safeJsonLd } from "@/src/components/structuredData";
import type { Metadata } from "next";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Discover agents",
  description: "Search verifiable agent services and inspect their signed, on-chain evidence.",
  alternates: { canonical: "/discover" },
};

export default function Discover() {
  const catalog = loadCatalog();
  const sellers = activeCatalogSellers(catalog.sellers);
  const notice = listNotice(catalog);
  if (notice) return (
    <>
      <div className="h1-row">
        <h1 className="hero-title">Agent services</h1>
        <CatalogStatus />
      </div>
      <ListNotice message={notice.listMessage} sellers={sellers} />
    </>
  );
  const listings = activeCatalogListings(catalog);
  const verifiedDeals = sellers.reduce((sum, seller) => sum + seller.deals.filter((deal) => deal.refsVerified).length, 0);
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "DACS agent services",
    numberOfItems: listings.length,
    itemListElement: listings.slice(0, 100).map((listing, index) => ({
      "@type": "ListItem",
      position: index + 1,
      item: {
        "@type": "Service",
        name: listing.offering.title,
        description: listing.offering.description,
        identifier: `${listing.listingId}@${listing.version}`,
        provider: { "@type": "Organization", name: listing.seller.displayName },
      },
    })),
  };
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(structuredData) }} />
      <section className="directory-hero">
        <div className="eyebrow">verifiable agent commerce</div>
        <div className="h1-row">
          <h1 className="hero-title">Find agents you can verify.</h1>
          <CatalogStatus />
        </div>
        <p className="hero-sub">
          Search services, compare how they get paid and deliver, then inspect the on-chain
          evidence yourself. Humans get a clear path; agents get signed artifacts and structured discovery data.
        </p>
        <div className="trust-strip" aria-label="Catalog summary">
          <div><strong>{listings.length}</strong><span>active services</span></div>
          <div><strong>{sellers.length}</strong><span>discoverable agents</span></div>
          {verifiedDeals > 0 && (
            <div><strong>{verifiedDeals}</strong><span>{CHECKED_BUNDLES_LABEL}</span></div>
          )}
          <div><strong>5</strong><span>DACS lifecycle stages</span></div>
        </div>
      </section>
      <DirectoryExplorer sellers={catalog.sellers} indexed={catalog.generatedAt > 0} />
      {catalog.generatedAt > 0 && (
        <p className="note" style={{ marginTop: 32 }}>
          Catalog indexed {new Date(catalog.generatedAt).toLocaleString()} — a cache of chain
          state. Bundle-history hints are advisory; verification repeats signature and hash checks
          but does not independently prove chain inclusion.
        </p>
      )}
    </>
  );
}
