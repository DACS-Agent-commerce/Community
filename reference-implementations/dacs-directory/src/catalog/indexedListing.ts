import type { AnchorRecord } from "./chain.js";
import type { ListingEvidence } from "./commitmentFinality.js";
import { verifyAnchoredListingResult } from "./listingVerification.js";
import { directoryRig } from "./rig.js";
import { loadScanState } from "./store.js";

/** Snapshot exactly the native fields used in admission, alongside the scan's proof for this locator. */
export function listingEvidence(
  anchor: AnchorRecord, locator: string, creates: Record<string, string> | undefined,
): ListingEvidence {
  const { data: raw, owner, programName, storageAddress, metadata } = anchor;
  return directoryRig()
    ? { raw, locator, rigAnchor: { owner, programName, storageAddress, metadata, createProof: creates?.[locator] } }
    : { raw, locator };
}

/** Recheck the node's current bytes against the same CREATE used by the index. */
export async function verifyIndexedListing(anchor: AnchorRecord, address: string) {
  const proof = directoryRig() ? loadScanState().rigListingCreates?.[address] : undefined;
  const verified = await verifyAnchoredListingResult(anchor, address, proof);
  return verified.ok ? verified.value : null;
}
