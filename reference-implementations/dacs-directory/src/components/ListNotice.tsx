import Link from "next/link";
import { servicePath } from "@/src/catalog/inspection";
import type { SellerRecord } from "@/src/catalog/types";

/**
 * What a page shows while the public list is not the current one: the message of `listNotice` and, for a list
 * from another network, the plain names in it. It has no badge, check, price or purchase step.
 */
export default function ListNotice({ message, sellers = [] }: { message: string; sellers?: SellerRecord[] }) {
  return (
    <section className="section" aria-label="State of the list">
      <div className="empty-state" role="status"><p>{message}</p></div>
      {sellers.map((seller) => (
        <article key={seller.primaryClaim} className="card" style={{ marginTop: 12 }}>
          <h2 className="card-section-title">
            <Link className="card-title-link" href={`/seller/${encodeURIComponent(seller.primaryClaim)}`}>{seller.displayName}</Link>
          </h2>
          <ul>
            {seller.listings.map((listing) => (
              <li key={`${listing.listingId}@${listing.version}`}>
                <Link className="text-link" href={servicePath(listing, seller.primaryClaim)}>{listing.offering.title}</Link>
                {` · version ${listing.version}${listing.status === "revoked" ? " · withdrawn" : ""}`}
                {listing.offering.description && <p className="agent-desc">{listing.offering.description}</p>}
              </li>
            ))}
          </ul>
          {seller.deals.length > 0 && <p className="meta">Deals, not checked now: {seller.deals.map((deal) => deal.jobId).join(", ")}</p>}
        </article>
      ))}
    </section>
  );
}
