import type { ListingEvidence } from "../catalog/commitmentFinality.js";
import { listingNetworkPin } from "../catalog/rig.js";

/** Deadline for one request VerifyDeal makes while it checks a deal. */
export const VERIFY_DEAL_REQUEST_TIMEOUT_MS = 15_000;

/** Shown in the verification result when a request misses its deadline. */
export const VERIFY_DEAL_TIMEOUT_MESSAGE = "The chain records took too long to answer. Try again in a moment.";

/** A request that did not finish within the deadline. */
export class VerifyDealTimeoutError extends Error {
  constructor() {
    super(VERIFY_DEAL_TIMEOUT_MESSAGE);
    this.name = "VerifyDealTimeoutError";
  }
}

const isTimeout = (error: unknown) => error instanceof DOMException && error.name === "TimeoutError";

interface ArtifactReply {
  ref?: string;
  value: Record<string, unknown> | null;
  rigAnchor?: ListingEvidence["rigAnchor"];
  networkProfile?: { pinVersion: string; chainIdentity: string };
  /** Why the Directory checks nothing now; the reply then has no value. */
  listMessage?: string;
}

async function fetchArtifactReply(params: string): Promise<ArtifactReply> {
  try {
    const res = await fetch(`/api/dacs/artifact?${params}`, { signal: AbortSignal.timeout(VERIFY_DEAL_REQUEST_TIMEOUT_MS) });
    const reply = await res.json() as ArtifactReply;
    if (reply.listMessage) throw new Error(reply.listMessage);
    return reply;
  } catch (error) {
    if (isTimeout(error)) throw new VerifyDealTimeoutError();
    throw error;
  }
}

/**
 * One artifact read through `/api/dacs/artifact`. Rejects with a `VerifyDealTimeoutError` past the deadline, and
 * with the Directory's own message when it refuses because the list is from another network.
 */
export async function fetchArtifact(params: string): Promise<Record<string, unknown> | null> {
  return (await fetchArtifactReply(params)).value ?? null;
}

/** The proxy supplies provenance separately. Never extract it from the signed value. */
export async function fetchDealListing(query: { ref: string } | {
  listingId: string; version: string; seller: string; contentHash: string;
}): Promise<ListingEvidence | null> {
  const pin = listingNetworkPin();
  if (!pin) {
    if (!("ref" in query)) return null;
    const raw = await fetchArtifact(`ref=${encodeURIComponent(query.ref)}`);
    return raw && { raw, locator: query.ref };
  }
  const { ref, value, rigAnchor, networkProfile } = await fetchArtifactReply(new URLSearchParams({ listing: "1", ...query }).toString());
  if (!ref || ("ref" in query && query.ref !== ref) || !value || !rigAnchor ||
      networkProfile?.pinVersion !== pin.pinVersion || networkProfile.chainIdentity !== pin.chainIdentity) return null;
  return { raw: value, locator: ref, rigAnchor };
}

/**
 * The registered owners and anchor refs of a deal, or null when the directory cannot supply them.
 * A missed deadline is not "no registration": it rejects with a `VerifyDealTimeoutError`.
 */
export async function registeredBundleRefs(jobId: string, bundleRef: string): Promise<{
  owners: unknown;
  buyerBundleRef: unknown;
  sellerBundleRef: unknown;
} | null> {
  try {
    const res = await fetch(`/api/dacs/deal-owners?jobId=${encodeURIComponent(jobId)}&bundleRef=${encodeURIComponent(bundleRef)}`, {
      signal: AbortSignal.timeout(VERIFY_DEAL_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json() as { owners: unknown; buyerBundleRef: unknown; sellerBundleRef: unknown };
  } catch (error) {
    if (isTimeout(error)) throw new VerifyDealTimeoutError();
    return null;
  }
}
