import type { AnchorRecord } from "./chain.js";
import { verifyAnchoredListingResult } from "./listingVerification.js";
import { directoryRig } from "./rig.js";
import { loadScanState } from "./store.js";

/** Recheck the node's current bytes against the same CREATE used by the index. */
export async function verifyIndexedListing(anchor: AnchorRecord, address: string) {
  const proof = directoryRig() ? loadScanState().rigListingCreates?.[address] : undefined;
  const verified = await verifyAnchoredListingResult(anchor, address, proof);
  return verified.ok ? verified.value : null;
}
