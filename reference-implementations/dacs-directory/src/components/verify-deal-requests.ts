import type { ListingEvidence } from "../catalog/commitmentFinality.js";
import { listingNetworkPin } from "../catalog/rig.js";

/** Deadline for one request VerifyDeal or the Verify page makes, including reading its reply. */
export const VERIFY_DEAL_REQUEST_TIMEOUT_MS = 15_000;

/** Shown in the verification result when a request misses its deadline. */
export const VERIFY_DEAL_TIMEOUT_MESSAGE = "The chain records took too long to answer. Try again in a moment.";

/**
 * Most bytes read of one reply. The Directory reads at most 1 MiB of a node's reply and passes on at most a
 * 256 KiB artifact with its metadata, so no reply it means to send comes near this.
 */
export const VERIFY_DEAL_MAX_REPLY_BYTES = 2 * 1024 * 1024;

/** Shown when a reply is longer than that. */
export const VERIFY_DEAL_TOO_LARGE_MESSAGE = "The Directory's reply is too large to read, so this deal can't be checked here.";

/** A request that did not finish within the deadline. */
export class VerifyDealTimeoutError extends Error {
  constructor() {
    super(VERIFY_DEAL_TIMEOUT_MESSAGE);
    this.name = "VerifyDealTimeoutError";
  }
}

/** A reply that passed the byte limit. */
export class VerifyDealReplyTooLargeError extends Error {
  constructor() {
    super(VERIFY_DEAL_TOO_LARGE_MESSAGE);
    this.name = "VerifyDealReplyTooLargeError";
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
  /** The node's answer when it was read: `present`, `absent` or `invalid`. */
  status?: string;
  /** Why the route refused the request. */
  error?: unknown;
}

/** Why a reply holds no Listing, or null when it doesn't say. */
function listingRefusal({ error, status }: ArtifactReply): string | null {
  if (typeof error === "string" && error) return error;
  if (status === "absent") return "the node has no record at the Listing's address";
  if (status === "invalid") return "the record at the Listing's address is not a Listing";
  return null;
}

/** The JSON of a reply, counted as it arrives so that one past the limit is never held or parsed. */
async function boundedReplyJson(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("The Directory sent an empty reply.");
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    bytes += value.byteLength;
    if (bytes > VERIFY_DEAL_MAX_REPLY_BYTES) {
      // The refusal is known; cancelling must neither delay nor replace it.
      void reader.cancel().catch(() => {});
      throw new VerifyDealReplyTooLargeError();
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** One request to the Directory's own API, within the deadline and the byte limit. */
async function directoryReply(path: string): Promise<{ ok: boolean; reply: unknown }> {
  try {
    const res = await fetch(path, { signal: AbortSignal.timeout(VERIFY_DEAL_REQUEST_TIMEOUT_MS) });
    return { ok: res.ok, reply: await boundedReplyJson(res) };
  } catch (error) {
    if (isTimeout(error)) throw new VerifyDealTimeoutError();
    throw error;
  }
}

async function fetchArtifactReply(params: string): Promise<ArtifactReply> {
  const reply = (await directoryReply(`/api/dacs/artifact?${params}`)).reply as ArtifactReply;
  if (reply.listMessage) throw new Error(reply.listMessage);
  return reply;
}

/**
 * One artifact read through `/api/dacs/artifact`. Rejects with a `VerifyDealTimeoutError` past the deadline, and
 * with the Directory's own message when it refuses because the list is from another network.
 */
export async function fetchArtifact(params: string): Promise<Record<string, unknown> | null> {
  return (await fetchArtifactReply(params)).value ?? null;
}

/**
 * The proxy supplies provenance separately. Never extract it from the signed value.
 * A Listing asked for by its signed tuple that the Directory can't supply rejects with the Directory's reason.
 */
export async function fetchDealListing(query: { ref: string } | {
  listingId: string; version: string; seller: string; contentHash: string;
}): Promise<ListingEvidence | null> {
  const pin = listingNetworkPin();
  if (!pin) {
    if (!("ref" in query)) return null;
    const raw = await fetchArtifact(`ref=${encodeURIComponent(query.ref)}`);
    return raw && { raw, locator: query.ref };
  }
  const reply = await fetchArtifactReply(new URLSearchParams({ listing: "1", ...query }).toString());
  const refusal = "ref" in query ? null : listingRefusal(reply);
  if (refusal) throw new Error(refusal);
  const { ref, value, rigAnchor, networkProfile } = reply;
  if (!ref || ("ref" in query && query.ref !== ref) || !value || !rigAnchor ||
      networkProfile?.pinVersion !== pin.pinVersion || networkProfile.chainIdentity !== pin.chainIdentity) return null;
  return { raw: value, locator: ref, rigAnchor };
}

interface DealOwners {
  owners?: { buyer?: string; seller?: string } | null;
  buyerBundleRef?: string | null;
  sellerBundleRef?: string | null;
  listMessage?: string;
  error?: string;
}

/**
 * The Directory's answer about who registered a deal; its fields are empty when the catalog has no such deal.
 * A request that fails or is refused rejects, with the Directory's own message when it gives one.
 */
async function dealOwners(jobId: string, bundleRef?: string): Promise<DealOwners> {
  const copy = bundleRef ? `&bundleRef=${encodeURIComponent(bundleRef)}` : "";
  const { ok, reply } = await directoryReply(`/api/dacs/deal-owners?jobId=${encodeURIComponent(jobId)}${copy}`);
  const answer = (reply ?? {}) as DealOwners;
  if (!ok || answer.listMessage) {
    throw new Error(answer.listMessage || answer.error || "The Directory could not look up this deal. Try again in a moment.");
  }
  return answer;
}

/** The storage address of the buyer's bundle for a deal id, or null when the catalog has no such deal. */
export async function buyerBundleRef(jobId: string): Promise<string | null> {
  return (await dealOwners(jobId)).buyerBundleRef || null;
}

/** The registered buyer of the deal that holds this copy, or null when the catalog names none. */
export async function registeredBuyer(jobId: string, bundleRef: string): Promise<string | null> {
  return (await dealOwners(jobId, bundleRef)).owners?.buyer || null;
}

/**
 * The registered owners and anchor refs of a deal, or null when the directory cannot supply them.
 * A missed deadline or an oversized reply is not "no registration": it rejects with its own error.
 */
export async function registeredBundleRefs(jobId: string, bundleRef: string): Promise<{
  owners?: unknown;
  buyerBundleRef?: unknown;
  sellerBundleRef?: unknown;
} | null> {
  try {
    return await dealOwners(jobId, bundleRef);
  } catch (error) {
    if (error instanceof VerifyDealTimeoutError || error instanceof VerifyDealReplyTooLargeError) throw error;
    return null;
  }
}
