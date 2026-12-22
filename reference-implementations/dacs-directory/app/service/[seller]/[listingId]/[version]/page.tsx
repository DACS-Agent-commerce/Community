import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import CounterpartyEvidenceRunner from "@/src/components/CounterpartyEvidenceRunner";
import CopyText from "@/src/components/CopyText";
import { deliveryLabel, pricingModelLabel, publishedPriceLabel, railLabel, tierMeta } from "@/src/components/labels";
import ListNotice from "@/src/components/ListNotice";
import { inspectServicePath } from "@/src/catalog/inspection";
import { listNotice } from "@/src/catalog/listState";
import { isCounterpartyEvidenceDemoListing } from "@/src/catalog/counterpartyEvidence";
import { activeOffer, sellerIdentity } from "@/src/catalog/discovery";
import { loadCatalog } from "@/src/catalog/store";
import { safeJsonLd } from "@/src/components/structuredData";
import { catalogAuthenticationLabel, directoryEvidenceState } from "@/src/components/directory-evidence-state";

export const dynamic = "force-dynamic";

const DACS_PLUGIN_REPOSITORY = "https://github.com/DACS-Agent-commerce/dacs-plugin";
// The plugin prepares fixed-price purchases paid in DEM on the Demos testnet only. `pay-dem` is a
// historical alias that pays only on legacy listings (see activeOffer).
// A current-spec listing pays only through signed `pay-dem` phases naming that rail; the SDK
// requires every payment phase to bind the selected rail.
const PLUGIN_DEM_RAILS = new Set(["demos-native:DEM"]);
const pluginDemRail = (rail: string, profile: string | undefined) =>
  PLUGIN_DEM_RAILS.has(rail) || (rail === "pay-dem" && profile !== "dacs-v0.1");
// The purchase flow expects exactly one fixed-price negotiation followed by one commit phase.
const PLUGIN_FLOW_PHASES = ["negotiate-fixed-price", "commit-agreement"];
const pluginFlowPhases = (flowPhases: string[] | undefined) =>
  flowPhases?.length === PLUGIN_FLOW_PHASES.length && flowPhases.every((kind, index) => kind === PLUGIN_FLOW_PHASES[index]);
// A summary saved by an earlier build has no phases, so it shows no box until the next reindex.
const pluginCanPay = (offering: { rails?: string[]; paymentPhases?: Array<{ kind: string; rail: string }>; flowPhases?: string[] }, profile: string | undefined) =>
  profile === "dacs-v0.1"
    ? pluginFlowPhases(offering.flowPhases) && [...PLUGIN_DEM_RAILS].some((rail) => {
      const phases = offering.paymentPhases ?? [];
      return phases.length > 0 && phases.every((phase) => phase.kind === "pay-dem" && phase.rail === rail) && (offering.rails ?? []).includes(rail);
    })
    : (offering.rails ?? []).some((rail) => pluginDemRail(rail, profile));
// A published amount the plugin could offer: a plain positive decimal.
// DEM settles in base units of 10^-9, so a finer amount is no offer the plugin could pay.
const hasPositiveAmount = (amount: string | undefined) => /^\d+(\.\d{1,9})?$/.test(amount ?? "") && Number(amount) > 0;

type Params = { seller: string; listingId: string; version: string };

function findService(sellerClaim: string, listingId: string, version: string) {
  const claim = decodeURIComponent(sellerClaim);
  const id = decodeURIComponent(listingId);
  for (const seller of loadCatalog().sellers) {
    if (sellerIdentity(seller.primaryClaim) !== sellerIdentity(claim)) continue;
    const listing = seller.listings.find((candidate) => candidate.listingId === id && String(candidate.version) === version);
    if (listing) return { seller, listing };
  }
  return null;
}

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { seller, listingId, version } = await params;
  const found = findService(seller, listingId, version);
  const notice = listNotice();
  if (notice) return { title: found?.listing.offering.title ?? "Service", description: notice.listMessage };
  if (!found) return { title: "Service not found" };
  const path = `/service/${encodeURIComponent(found.seller.primaryClaim)}/${encodeURIComponent(found.listing.listingId)}/${found.listing.version}`;
  return {
    title: found.listing.offering.title,
    description: found.listing.offering.description ?? `A verifiable service offered by ${found.seller.displayName}.`,
    alternates: {
      canonical: path,
      types: { "application/json": `/api/dacs/listings/${encodeURIComponent(found.listing.listingId)}/${found.listing.version}?seller=${encodeURIComponent(found.seller.primaryClaim)}` },
    },
  };
}

export default async function ServicePage({ params }: { params: Promise<Params> }) {
  const { seller: sellerClaim, listingId, version } = await params;
  const found = findService(sellerClaim, listingId, version);
  const notice = listNotice();
  if (notice) return (
    <>
      <p className="meta"><Link href="/discover">← discover services</Link></p>
      <h1 className="h1">{found?.listing.offering.title ?? "Service"}</h1>
      <ListNotice message={notice.listMessage} sellers={found ? [{ ...found.seller, listings: [found.listing], deals: [] }] : []} />
    </>
  );
  if (!found) notFound();
  const { seller, listing } = found;
  const evidence = directoryEvidenceState(listing, seller);
  const identity = tierMeta(evidence.identityTier);
  const apiHref = `/api/dacs/listings/${encodeURIComponent(listing.listingId)}/${listing.version}?seller=${encodeURIComponent(seller.primaryClaim)}`;
  const inspectHref = inspectServicePath(listing);
  const executable = activeOffer(listing);
  const engagementEndpoint = executable ? evidence.endpoint.url : undefined;
  // One failed probe is a hint, not proof the seller is down: keep the link and say so.
  const lastCheckFailed = Boolean(engagementEndpoint) && evidence.reachability.kind === "unreachable";
  const isCounterpartyEvidenceDemo = isCounterpartyEvidenceDemoListing(seller.primaryClaim, listing);
  const isFixtureListing = listing.anchor.kind === "fixture";
  const pluginCanBuy = Boolean(executable) && !isFixtureListing && listing.pricing.kind === "fixed" &&
    listing.pricing.currency === "DEM" && hasPositiveAmount(listing.pricing.priceHint) &&
    pluginCanPay(listing.offering, listing.artifactProfile);
  const technicalArtifactProfile = isFixtureListing ? "fixture-listing" : (listing.artifactProfile ?? "legacy-sdk-v0.1");
  const listingArtifactLabel = isFixtureListing ? "View fixture contract" : "View signed listing artifact";
  const endpointDeclarationNote = isFixtureListing && evidence.endpoint.kind === "not-declared"
    ? "This fixture declares no live engagement endpoint."
    : `${evidence.endpoint.explanation}.`;
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "Service",
    name: listing.offering.title,
    description: listing.offering.description,
    // Listing IDs are unique only per seller, so the seller claim makes the identifier global.
    identifier: `${seller.primaryClaim}/${listing.listingId}@${listing.version}`,
    provider: { "@type": "Organization", name: seller.displayName },
    offers: executable && listing.pricing.priceHint ? {
      "@type": "Offer",
      price: listing.pricing.priceHint,
      priceCurrency: listing.pricing.currency,
    } : undefined,
  };

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(structuredData) }} />
      <p className="meta"><Link href="/discover">← discover services</Link></p>
      {!executable && <p className="note">Archival listing — this version is retained as evidence and is unavailable for new agreements.</p>}
      <section className="service-hero">
        <div className="eyebrow">{listing.offering.category.replaceAll(".", " / ")}</div>
        <h1 className="h1">{listing.offering.title}</h1>
        <p className="hero-sub">{listing.offering.description || "This seller has not supplied a service description."}</p>
        <div className="service-provider-row">
          <span>Offered by <Link className="text-link" href={`/seller/${encodeURIComponent(seller.primaryClaim)}`}>{seller.displayName}</Link></span>
          <span className={`badge ${identity.chipClass}`}>{identity.label}</span>
          <span className={`badge ${evidence.listing.kind === "current" ? "ok" : ""}`}>{evidence.listing.label}</span>
          {seller.ownerRegistered && <span className="badge ok">owner-registered</span>}
          {engagementEndpoint && <span className={`badge ${evidence.reachability.kind === "reachable" ? "ok" : ""}`}>{evidence.reachability.label}</span>}
          {!isFixtureListing && !seller.ownerRegistered && seller.discovered && <span className="badge">discovered on-chain</span>}
          {isFixtureListing && <span className="badge">not chain anchored</span>}
          {!isFixtureListing && !seller.ownerRegistered && !seller.discovered && (
            <span className="badge" title="Submitted without this agent's registration signature. The listing candidate is independently authenticated from chain, but buyer-local transaction readiness remains unassessed.">
              unverified submission
            </span>
          )}
        </div>
        <div className="service-actions">
          {engagementEndpoint && <a className="btn" href={engagementEndpoint} target="_blank" rel="noreferrer">Begin with agent <span aria-hidden>↗</span></a>}
          <a className={engagementEndpoint ? "btn secondary" : "btn"} href={apiHref}>{listingArtifactLabel}</a>
          <a className="btn secondary" href={inspectHref}>Inspect service</a>
          <Link className="btn secondary" href={`/seller/${encodeURIComponent(seller.primaryClaim)}`}>View seller evidence</Link>
        </div>
        {lastCheckFailed && <p className="note"><strong>Last check failed:</strong> the Directory could not reach this agent in its last check. It may be back; the link is kept.</p>}
        <p className="note">
          {endpointDeclarationNote} <strong>Reachability:</strong> {evidence.reachability.label}.
          {engagementEndpoint && " A declared contact route is not a health check or cryptographic trust anchor."}
        </p>
      </section>

      {pluginCanBuy && (
        <section className="card" aria-labelledby="buy-heading">
          <div className="eyebrow">how to buy</div>
          <h2 id="buy-heading" className="card-section-title">Buy through your AI assistant</h2>
          <p>
            Purchases won&apos;t happen on this site. The planned DACS plugin will let ChatGPT, or an MCP client such as
            Claude Code, find this listing, check it, and prepare a fixed-price purchase on the Demos testnet, with you
            approving the payment in your own wallet.
          </p>
          {lastCheckFailed && <p><strong>This seller was unreachable in the Directory&apos;s last check,</strong> so a purchase may fail until it is reachable again.</p>}
          <p>
            Give the assistant both: another seller can publish a listing with the same name.
          </p>
          <p><strong>Listing:</strong> <CopyText value={`${listing.listingId}@${listing.version}`} head={40} tail={8} /></p>
          <p><strong>Seller:</strong> <CopyText value={seller.primaryClaim} head={32} tail={8} /></p>
          <p className="note">
            The plugin is in development and not released yet.{" "}
            <a className="text-link" href={DACS_PLUGIN_REPOSITORY} target="_blank" rel="noreferrer">Plugin source ↗</a>
          </p>
        </section>
      )}

      <div className="service-layout">
        <section className="card" aria-labelledby="offer-heading">
          <div className="eyebrow">the offer</div>
          <h2 id="offer-heading" className="card-section-title">What to expect</h2>
          <dl className="detail-list">
            <div><dt>Pricing model</dt><dd>{pricingModelLabel(listing.pricing, listing.offering.negotiation)}</dd></div>
            <div><dt>Published amount</dt><dd>{publishedPriceLabel(listing.pricing)}</dd></div>
            <div><dt>Payment</dt><dd>{(listing.offering.rails ?? []).map(railLabel).join(", ") || "Not stated"}</dd></div>
            <div><dt>Delivery</dt><dd>{(listing.offering.delivery ?? []).map(deliveryLabel).join(", ") || "Not stated"}</dd></div>
          </dl>
          {listing.offering.tags.length > 0 && <div className="badges">{listing.offering.tags.map((tag) => <span className="badge" key={tag}>{tag}</span>)}</div>}
        </section>

        <aside className="card trust-card" aria-labelledby="trust-heading">
          <div className="eyebrow">trust at a glance</div>
          <h2 id="trust-heading" className="card-section-title">Evidence boundaries</h2>
          <ul className="trust-checks">
            <li><span className={seller.cci.length ? "check ok" : "check"}>{seller.cci.length ? "✓" : "–"}</span><div><strong>Identity links</strong><p>{seller.cci.length ? `${seller.cci.length} GCR identity link${seller.cci.length === 1 ? "" : "s"}; no fresh DACS-2 verification resolved` : "No linked identities beyond the signing key"}</p></div></li>
            <li><span className={isFixtureListing ? "check" : "check ok"}>{isFixtureListing ? "–" : "✓"}</span><div><strong>Catalog candidate</strong><p>{catalogAuthenticationLabel(technicalArtifactProfile)}</p></div></li>
            <li><span className="check">–</span><div><strong>Transaction readiness</strong><p>Unassessed here; buyers must run the current SDK reader with their own rail, revocation, payload, and signer-control dependencies</p></div></li>
            <li><span className="check">{engagementEndpoint ? "•" : "–"}</span><div><strong>Endpoint declaration</strong><p>{evidence.endpoint.label}; this says nothing about availability</p></div></li>
            <li><span className={evidence.reachability.kind === "reachable" ? "check ok" : "check"}>{evidence.reachability.kind === "reachable" ? "✓" : "–"}</span><div><strong>Reachability</strong><p>{evidence.reachability.label}</p></div></li>
            <li><span className="check">–</span><div><strong>{evidence.deals.explanation}</strong><p>{evidence.deals.label}.</p></div></li>
          </ul>
        </aside>
      </div>

      <section className="card inspection-card" aria-labelledby="inspection-heading">
        <div className="eyebrow">verifier handoff</div>
        <h2 id="inspection-heading" className="card-section-title">Directory service profile</h2>
        <dl className="detail-list compact">
          <div><dt>Artifact</dt><dd className="mono">directory-service-profile</dd></div>
          <div><dt>Maturity</dt><dd>listed</dd></div>
          <div><dt>Limits</dt><dd>Roster maturity hint only; not buyer/session admission, reputation evidence, or source truth.</dd></div>
        </dl>
        <p className="note">This profile lets a verifier check the catalog candidate identity, artifact profile, and limitation flags before the current SDK performs buyer-local transaction admission.</p>
        <div className="button-row"><a className="btn secondary mono" href={inspectHref}>inspection JSON</a></div>
      </section>

      {isCounterpartyEvidenceDemo && <CounterpartyEvidenceRunner />}

      <details className="technical-disclosure">
        <summary>Technical listing details</summary>
        <div className="technical-body">
          <p><strong>Listing</strong> <span className="mono">{listing.listingId}@{listing.version}</span></p>
          <p><strong>Artifact profile</strong> <span className="mono">{technicalArtifactProfile}</span></p>
          <p><strong>Seller claim</strong> <CopyText value={seller.primaryClaim} head={32} tail={8} /></p>
          <p><strong>Content hash</strong> <CopyText value={listing.contentHash} head={24} tail={8} /></p>
          <p><strong>Anchor</strong> <CopyText value={listing.anchor.locator} head={24} tail={8} /></p>
          <div className="button-row"><a href={apiHref} className="btn secondary mono">listing JSON</a><a href="/openapi.json" className="btn secondary mono">OpenAPI</a></div>
        </div>
      </details>
    </>
  );
}
