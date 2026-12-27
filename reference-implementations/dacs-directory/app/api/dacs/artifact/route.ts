import { directoryJson } from "@/src/catalog/networkResponse";
/**
 * GET /api/dacs/artifact?ref=<address>        — read a raw anchored artifact
 * GET /api/dacs/artifact?owner=<claim>&name=… — read via owner-scoped derivation
 * In rig mode listing=1 returns native fields and the scan's CREATE proof.
 * Current bundles identify a Listing by seller and signed tuple instead of ref.
 *
 * TRUST MODEL: this proxy fetches bytes because browsers cannot reach the node
 * cross-origin. Browser cryptography validates internal signatures and hashes,
 * but without a chain inclusion proof the proxy/RPC remains trusted for the
 * claim that those exact bytes occupy the requested native address.
 *
 * Replies carry `status`: `present`, `absent` or `invalid` are the node's own
 * answers; an unreachable, slow or failing node is `unavailable` with HTTP 503,
 * never an empty 200, so callers cannot mistake an outage for an absent artifact.
 */
import { NextRequest } from "next/server";
import { readAnchorResult } from "@/src/catalog/chain";
import { sellerIdentity } from "@/src/catalog/discovery";
import { findArchivedListingVersion, loadCatalog, loadScanState, resolveProgramAddress } from "@/src/catalog/store";
import { listingEvidence } from "@/src/catalog/indexedListing";
import { verifyReferencedListing } from "@/src/catalog/listingVerification";
import { otherNetworkRefusal } from "@/src/catalog/listState";
import { directoryRig } from "@/src/catalog/rig";

export async function GET(req: NextRequest) {
  const refusal = otherNetworkRefusal();
  if (refusal) return refusal;
  const q = req.nextUrl.searchParams;
  let ref = q.get("ref");
  const rigListing = q.get("listing") === "1" && directoryRig();
  let expectedHash: string | undefined;
  if (rigListing && !ref) {
    const listingId = q.get("listingId");
    const version = q.get("version");
    const seller = q.get("seller");
    const hash = q.get("contentHash");
    if (!listingId || !version || !seller || !hash) return directoryJson({ error: "missing Listing tuple" }, { status: 400 });
    const identity = sellerIdentity(seller);
    const listing = loadCatalog().sellers.flatMap(s => s.listings)
      .find(l => l.listingId === listingId && String(l.version) === version && l.contentHash === hash &&
        sellerIdentity(l.seller.primaryClaim) === identity)
      ?? findArchivedListingVersion({ listingId, version, seller, contentHash: hash });
    if (!listing || listing.contentHash !== hash) return directoryJson({ error: "unknown Listing tuple" }, { status: 404 });
    ref = listing.anchor.locator;
    expectedHash = hash;
  }
  const owner = q.get("owner");
  const name = q.get("name");
  if (!ref && owner && name) {
    ref = resolveProgramAddress(owner, name);
    if (!ref) {
      return directoryJson({ error: "more than one program uses this owner and name; the artifact is indeterminate" }, { status: 409 });
    }
  }
  if (!ref) return directoryJson({ error: "need ?ref= or ?owner=&name=" }, { status: 400 });
  const read = await readAnchorResult(ref);
  if (read.status === "unavailable") {
    return directoryJson({ error: "the node could not be read; the artifact is indeterminate", ref, status: read.status, reason: read.reason, value: null }, { status: 503 });
  }
  if (rigListing && read.status === "present") {
    const evidence = listingEvidence(read.record, ref, loadScanState().rigListingCreates);
    const verified = await verifyReferencedListing(evidence);
    if (!verified || (expectedHash !== undefined && verified.contentHash !== expectedHash)) {
      return directoryJson({ error: "Listing anchor failed verification" }, { status: 502 });
    }
    return directoryJson({ ref, status: read.status, value: evidence.raw, rigAnchor: evidence.rigAnchor });
  }
  return directoryJson({ ref, status: read.status, value: read.status === "present" ? read.record.data : null });
}
