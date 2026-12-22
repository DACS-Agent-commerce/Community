import { isListing } from "@kynesyslabs/dacs/artifacts";
import { safePublicEndpoint } from "./publicEndpoint.js";
import { listingNetworkPin } from "./rig.js";

export function listingSellerEndpoint(value: unknown): string | undefined {
  const rig = listingNetworkPin();
  if (!rig) return safePublicEndpoint(value);
  return typeof value === "string" && rig.sellerOrigins.includes(value) ? value : undefined;
}

// The pinned reader only knows HTTPS. Check a rig origin separately and let
// the reader validate the rest. Never change the bytes signed or published.
export function isDirectoryListingShape(raw: Record<string, unknown>, validate: typeof isListing = isListing): boolean {
  const seller = raw.seller && typeof raw.seller === "object" && !Array.isArray(raw.seller)
    ? raw.seller as Record<string, unknown> : null;
  if (!listingNetworkPin() || seller?.publicEndpoint === undefined) return validate(raw);
  if (!listingSellerEndpoint(seller.publicEndpoint)) return false;
  const { publicEndpoint, ...rest } = seller;
  return validate({ ...raw, seller: rest });
}
