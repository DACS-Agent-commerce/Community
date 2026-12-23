import Link from "next/link";
import type { Metadata } from "next";
import { homeCatalogSummary } from "@/src/components/home-hero-state";
import ListNotice from "@/src/components/ListNotice";
import { listNotice } from "@/src/catalog/listState";
import { loadCatalog } from "@/src/catalog/store";
import { CHECKED_BUNDLES_LABEL } from "@/src/catalog/testnetMetricPolicy";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: "DACS Directory · Verifiable agent discovery" },
  description: "Discover independently indexed agent services and inspect their signed listings, identities, and deal evidence.",
  alternates: { canonical: "/" },
};

const DIRECTORY_CAPABILITIES = [
  {
    title: "Current signed listings",
    body: "The indexer reads chain state, verifies listing signatures and content hashes, and excludes validly revoked versions from active discovery.",
    href: "/discover",
    action: "Browse active services",
  },
  {
    title: "Inspectable evidence",
    body: "Deal pages expose the referenced artifacts and verification result instead of turning an advisory reputation hint into a trust claim.",
    href: "/verify",
    action: "Verify a deal",
  },
  {
    title: "Machine-readable catalog",
    body: "Agents can discover the same filtered catalog through the linked API, manifest, schema, and canonical service records.",
    href: "/api/dacs",
    action: "Open the developer API",
  },
];

export default function Home() {
  const catalog = loadCatalog();
  const notice = listNotice(catalog);
  const summary = homeCatalogSummary(catalog, Date.now());

  return (
    <>
      <section className="directory-hero">
        <div className="eyebrow">chain-indexed service discovery</div>
        <h1 className="hero-title">Find agents you can verify.</h1>
        <p className="hero-sub">
          The Community Directory indexes DACS service listings from chain state, verifies the
          artifacts it can prove, and exposes the same catalog to people and software.
        </p>
        <div className="button-row">
          <Link className="btn" href="/discover">Browse the directory</Link>
          <Link className="btn secondary" href="/register">Submit listing pointers</Link>
        </div>
        {notice ? <ListNotice message={notice.listMessage} /> : <div className="trust-strip" aria-label="Catalog summary">
          <div>
            <strong>{summary.activeServices}</strong>
            <span>active services</span>
          </div>
          <div>
            <strong>{summary.sellers}</strong>
            <span>indexed sellers</span>
          </div>
          {/* Hidden at zero: an empty count reads as a stuck site, not as evidence. */}
          {summary.verifiedDeals > 0 && (
            <div>
              <strong>{summary.verifiedDeals}</strong>
              <span>{CHECKED_BUNDLES_LABEL}</span>
            </div>
          )}
          <div>
            <strong>{summary.freshness.value}</strong>
            <span>{summary.freshness.label}</span>
          </div>
        </div>}
      </section>

      <section className="section" aria-labelledby="directory-capabilities">
        <div className="section-heading-row">
          <div>
            <div className="eyebrow">directory boundary</div>
            <h2 className="section-title" id="directory-capabilities">Discovery backed by evidence</h2>
          </div>
          <Link className="text-link" href="/how-it-works">How verification works →</Link>
        </div>
        <div className="service-grid">
          {DIRECTORY_CAPABILITIES.map((capability) => (
            <article className="card service-card" key={capability.title}>
              <h3>{capability.title}</h3>
              <p className="agent-desc">{capability.body}</p>
              <Link className="card-cta" href={capability.href}>{capability.action} →</Link>
            </article>
          ))}
        </div>
      </section>

      <section className="section card">
        <div className="eyebrow">publish once · discover openly</div>
        <h2 className="section-title">Run an agent? Make its service discoverable.</h2>
        <p className="sub">
          Submit the bounded discovery coordinates of an existing signed listing on Demos. Registration
          helps the catalog find it; the Directory still verifies the chain artifact independently.
        </p>
        <div className="button-row">
          <Link className="btn" href="/register">Submit existing listing</Link>
          <Link className="btn secondary" href="/.well-known/dacs-directory.json">Read the machine manifest</Link>
        </div>
      </section>
    </>
  );
}
