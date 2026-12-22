import { legacyListingHash } from "./legacyListingHash.js";
import { stripSignature } from "@kynesyslabs/dacs/canonical";
import {
  isLegacyMvpAttestationBundle,
} from "@kynesyslabs/dacs/artifacts";
import type { BundleVerification } from "@kynesyslabs/dacs";

import { bundleSignerPolicy, demosSigningIdentity } from "./bundleSignerPolicy.js";
import { exactListingTuple } from "./commitmentContext.js";
import { listingSellerEndpoint, storedListingHash, verifyReferencedListing, type ListingReference } from "./listingVerification.js";
import {
  resolvePrimaryClaimKey,
  resolveDemosPrimaryClaimKey,
  verifyPrimaryClaimSignature,
  type ResolvePrimaryClaimKey,
} from "./primaryClaimKey.js";
import type { DealRecord, RegisteredDeal } from "./types.js";

// This is the legacy SDK compatibility path. Current-profile agreement artifacts,
// including payee-bound agreements, are selected and verified by evidenceGraph.ts.
// Do not add the payee-bound domain here without also replacing the legacy SDK
// artifact shape/party checks below; the compatibility reader must fail closed.
const SEPARATORS: Record<string, string> = {
  "dacs-3-agreement": "dacs-agreement:v1:",
  "dacs-4-evidence": "dacs-evidence:v1:",
  "dacs-2-verifyresult": "dacs-composite:v1:",
};

function decode(value: string): Uint8Array | null {
  const hex = value.replace(/^(0x)+/i, "");
  if (/^[0-9a-fA-F]{128}$/.test(hex)) return Uint8Array.from(Buffer.from(hex, "hex"));
  try {
    const bytes = Buffer.from(value, "base64url");
    return bytes.length === 64 ? Uint8Array.from(bytes) : null;
  } catch {
    return null;
  }
}

export function hasRequiredBundleSignatures(result: BundleVerification, rawBundle: unknown): boolean {
  const bundle = result.bundle;
  if (!bundle || !rawBundle || typeof rawBundle !== "object" || Array.isArray(rawBundle)) return false;
  const raw = rawBundle as Record<string, unknown>;
  const rawSignatures = raw.signatures;
  if (raw.signature !== undefined || !Array.isArray(rawSignatures) ||
      rawSignatures.length !== result.signatures.length) return false;
  for (let index = 0; index < rawSignatures.length; index++) {
    const value = rawSignatures[index];
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const signature = value as Record<string, unknown>;
    if (signature.algorithm !== "ed25519" || signature.party !== result.signatures[index].party ||
        typeof signature.value !== "string" || signature.value.length === 0) return false;
  }
  const valid = new Set(result.signatures.filter((s) => s.verdict === "valid").map((s) => s.party));
  return bundleSignerPolicy(bundle, valid, result.signatures.length > 0 &&
    result.signatures.every((signature) => signature.verdict === "valid"),
    { legacyDemosAliases: true });
}

/** Return the role registered for this exact copy address, if the directory knows it. */
export function registeredAnchorRole(
  bundleRef: string,
  buyerBundleRef: unknown,
  sellerBundleRef: unknown,
): "buyer" | "seller" | null {
  const ref = bundleRef.toLowerCase();
  return typeof buyerBundleRef === "string" && buyerBundleRef.toLowerCase() === ref
    ? "buyer"
    : typeof sellerBundleRef === "string" && sellerBundleRef.toLowerCase() === ref
      ? "seller"
      : null;
}

/** Bind the unhashed per-copy role to the address the directory registered for it. */
export function bundleMatchesRegisteredAnchor(
  bundle: { anchoredByRole?: unknown } | undefined,
  bundleRef: string,
  buyerBundleRef: unknown,
  sellerBundleRef: unknown,
): boolean {
  const expectedRole = registeredAnchorRole(bundleRef, buyerBundleRef, sellerBundleRef);
  return expectedRole !== null && bundle?.anchoredByRole === expectedRole;
}

/**
 * Bind a catalog-submitted deal pointer to the identities and job id covered by
 * the verified bundle signatures. Registration fields are routing hints only;
 * they must never be allowed to reassign somebody else's bundle/reputation.
 */
export function bundleMatchesRegisteredDeal(
  bundle: BundleVerification["bundle"],
  deal: RegisteredDeal,
  catalogSeller: string,
): boolean {
  if (!isLegacyMvpAttestationBundle(bundle) || bundle.jobId !== deal.jobId) return false;
  const buyers = bundle.parties.filter((p) => p.role === "buyer");
  const sellers = bundle.parties.filter((p) => p.role === "seller");
  return buyers.length === 1 && sellers.length === 1 &&
    demosSigningIdentity(buyers[0].primaryClaim) !== demosSigningIdentity(sellers[0].primaryClaim) &&
    buyers[0].primaryClaim === deal.owners.buyer &&
    sellers[0].primaryClaim === deal.owners.seller &&
    sellers[0].primaryClaim === catalogSeller;
}

/**
 * Keep at most one verified reputation record per buyer and signed job, and per
 * bundle ref. A jobId is unique only per producer, so two buyers' deals with
 * the same jobId are distinct records.
 */
export function dedupeVerifiedDeals(deals: DealRecord[]): DealRecord[] {
  const jobs = new Set<string>();
  const refs = new Set<string>();
  return deals.filter((deal) => {
    if (!deal.refsVerified) return true;
    const job = `${demosSigningIdentity(deal.owners.buyer)}\n${deal.jobId}`;
    const ref = deal.buyerBundleRef.toLowerCase();
    if (jobs.has(job) || refs.has(ref)) return false;
    jobs.add(job);
    refs.add(ref);
    return true;
  });
}

export interface ResolvedArtifact extends ListingReference {
  kind: string;
}

// A current Listing keeps its own hash profile even when a historical bundle
// references it. Other artifacts on this path use the frozen SDK-MVP format.
function referenceHash(artifact: ResolvedArtifact, expectedHash?: string): string {
  return artifact.kind === "dacs-1-listing"
    ? storedListingHash(artifact.raw, expectedHash)
    : legacyListingHash(stripSignature(artifact.raw));
}

interface ExpectedArtifact {
  kind: string;
  id: string;
  contentHash: string;
}

function expectedArtifacts(verification: BundleVerification): ExpectedArtifact[] | null {
  const bundle = verification.bundle;
  const extended = bundle as unknown as Record<string, unknown> | undefined;
  // The pinned compatibility SDK does not resolve or report amendments/ratings.
  // A nonempty set must fail closed here instead of receiving a partial "strict"
  // verdict. The current-profile evidence graph resolves ratingRefs separately.
  if (!isLegacyMvpAttestationBundle(bundle) ||
      !bundle.agreementRef || bundle.agreementRef.kind !== "dacs-3-agreement" ||
      bundle.settlementEvidence.some((ref) => ref.kind !== "dacs-4-evidence") ||
      bundle.vetRecords.some((ref) => ref.kind !== "dacs-2-verifyresult") ||
      [extended?.amendments, extended?.ratingRefs].some((refs) => refs !== undefined &&
        (!Array.isArray(refs) || refs.length > 0))) return null;
  const expected: ExpectedArtifact[] = [
    { kind: "dacs-3-agreement", id: bundle.agreementRef.id, contentHash: bundle.agreementRef.contentHash },
    ...bundle.settlementEvidence.map((ref) => ({ kind: "dacs-4-evidence", id: ref.id, contentHash: ref.contentHash })),
    ...bundle.vetRecords.map((ref) => ({ kind: "dacs-2-verifyresult", id: ref.id, contentHash: ref.contentHash })),
    { kind: "dacs-1-listing", id: String(bundle.listingRef.listingId), contentHash: bundle.listingRef.contentHash },
  ];
  const ids = new Set(expected.map((ref) => `${ref.kind}\n${ref.id}`));
  const hashes = new Set(expected.map((ref) => ref.contentHash));
  if (ids.size !== expected.length || hashes.size !== expected.length) return null;
  const topLevelRefs = new Set(expected.slice(1, -1).map((ref) => `${ref.kind}\n${ref.id}\n${ref.contentHash}`));
  const phases = bundle.phaseSummary as unknown as Array<Record<string, unknown>>;
  for (const phase of phases) {
    if (phase.attestationRef === undefined) continue;
    const back = phase.attestationRef;
    if (!back || typeof back !== "object" || Array.isArray(back)) return null;
    const ref = back as Record<string, unknown>;
    if (!topLevelRefs.has(`${ref.kind}\n${ref.id}\n${ref.contentHash}`)) return null;
  }
  return expected;
}

/** Why both readers refuse an older-format deal that `olderFormatCannotCheck` matches. */
export const OLDER_FORMAT_HTTP_SELLER =
  "This older deal format can't be checked for a Listing with a private http seller address.";

const LISTING_PIN_FIELDS = ["listingId", "version", "contentHash"];

/** Whether an agreement's Listing pin has the three pin fields, no other, and the same values as the bundle's `pin`. */
function sameListingPin(value: unknown, pin: Record<string, unknown>): boolean {
  if (value === null || typeof value !== "object") return false;
  const fields = value as Record<string, unknown>;
  return Object.keys(fields).length === LISTING_PIN_FIELDS.length &&
    LISTING_PIN_FIELDS.every((field) => Object.hasOwn(fields, field) && fields[field] === pin[field]);
}

/**
 * True when an older-format `bundle` and its agreement pin `listing` alike, the Listing passes every check, and
 * its seller address is http. Only a signed rig profile approves such an address, and the SDK reader of this
 * format would call the Listing malformed. Any other fault gives false, so that reader reports it.
 */
export async function olderFormatCannotCheck(
  listing: ListingReference,
  bundle: Record<string, unknown> | null,
  artifacts: ResolvedArtifact[],
): Promise<boolean> {
  const seller = listing.raw.seller as { publicEndpoint?: unknown } | null | undefined;
  if (!listingSellerEndpoint(seller?.publicEndpoint)?.startsWith("http:")) return false;
  const agreement = artifacts.find((artifact) => artifact.kind === "dacs-3-agreement")?.raw;
  const pin = { ...bundle?.listingRef as Record<string, unknown> | undefined };
  const verified = sameListingPin(agreement?.dacsSdkListingPin, pin) ? await verifyReferencedListing(listing) : null;
  if (!verified || !bundle) return false;
  const parties = bundle.parties as Array<{ role: string; primaryClaim: string }>;
  return pin.contentHash === verified.contentHash && exactListingTuple(pin, listing.raw) &&
    parties.some((party) => party.role === "seller" &&
      demosSigningIdentity(party.primaryClaim) === demosSigningIdentity(verified.sellerClaim));
}

/** Whether every reference other than the Listing passed. */
export const otherRefsOk = (refs: BundleVerification["refs"]): boolean =>
  refs.every((ref) => ref.kind === "dacs-1-listing" || ref.verdict === "ok");

/**
 * Signature validation layered on top of the SDK's shape/hash ref checks.
 *
 * `partyClaims` is the set of primaryClaims on the bundle. It binds signer
 * IDENTITY (not just "some valid signature"):
 *  - dacs-3-agreement: buyer AND seller (named in the artifact) must sign.
 *  - dacs-4-evidence: settlement evidence is produced by the transacting
 *    parties, so at least one signer must be a bundle party.
 *  - dacs-2-verifyresult: the vetting record may be signed by an external
 *    verifier not listed as a party, so we require a valid signature but do
 *    NOT constrain the signer to the party set. Integrity is still anchored
 *    by the parent bundle's hash-binding of this ref.
 */
export async function verifyReferencedArtifactSignature(
  artifact: ResolvedArtifact,
  partyClaims: Set<string> = new Set(),
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<boolean> {
  if (artifact.kind === "dacs-1-listing") return (await verifyReferencedListing(artifact, resolveKey)) !== null;
  const separator = SEPARATORS[artifact.kind];
  if (!separator) return false;
  const raw = artifact.raw;
  const scope = { ...stripSignature(raw) };
  delete scope.signatures;
  const hasPlural = raw.signatures !== undefined;
  const hasSingular = raw.signature !== undefined;
  if (hasPlural === hasSingular) return false;
  const entries = hasPlural
    ? Array.isArray(raw.signatures) ? raw.signatures : []
    : raw.signature && typeof raw.signature === "object" && !Array.isArray(raw.signature)
      ? [raw.signature] : [];
  if (entries.length === 0) return false;
  const validSigners = new Set<string>();
  const message = Buffer.from(separator + legacyListingHash(scope), "utf8");
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const s = entry as Record<string, unknown>;
    const signer = typeof s.signer === "string" ? s.signer : typeof s.party === "string" ? s.party : null;
    if (s.algorithm !== "ed25519" || !signer || typeof s.value !== "string") return false;
    const signature = decode(s.value);
    if (!signature) return false;
    const verified = await verifyPrimaryClaimSignature(
      message, signature, signer, s.algorithm, resolveKey,
    );
    if (!verified) return false;
    validSigners.add(verified.canonicalClaim);
  }
  if (artifact.kind === "dacs-3-agreement") {
    const buyer = scope.buyer;
    const seller = scope.seller;
    if (typeof buyer !== "string" || typeof seller !== "string") return false;
    const resolved = await Promise.all([
      resolvePrimaryClaimKey(buyer, "ed25519", resolveKey),
      resolvePrimaryClaimKey(seller, "ed25519", resolveKey),
    ]);
    return resolved.every((claim) => claim && validSigners.has(claim.canonicalClaim));
  }
  if (artifact.kind === "dacs-4-evidence") {
    const parties = await Promise.all([...partyClaims].map((claim) =>
      resolvePrimaryClaimKey(claim, "ed25519", resolveKey)));
    return parties.some((claim) => claim && validSigners.has(claim.canonicalClaim));
  }
  return true;
}

export async function refsPassStrictPolicy(
  verification: BundleVerification,
  artifacts: ResolvedArtifact[],
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<boolean> {
  if (!verification.ok || verification.refs.some((r) => r.verdict !== "ok")) return false;
  const expected = expectedArtifacts(verification);
  if (!expected || artifacts.length !== expected.length || verification.refs.length !== expected.length) return false;
  const bundleBuyers = verification.bundle?.parties.filter((party) => party.role === "buyer") ?? [];
  const bundleSellers = verification.bundle?.parties.filter((party) => party.role === "seller") ?? [];
  if (bundleBuyers.length !== 1 || bundleSellers.length !== 1) return false;
  for (let index = 0; index < expected.length; index++) {
    const want = expected[index];
    const ref = verification.refs[index];
    const artifact = artifacts[index];
    if (ref.kind !== want.kind || ref.id !== want.id || artifact.kind !== want.kind) return false;
    if ((artifact.kind === "dacs-3-agreement" || artifact.kind === "dacs-4-evidence") &&
        artifact.raw.jobId !== verification.bundle?.jobId) return false;
    if (artifact.kind === "dacs-3-agreement" &&
        (artifact.raw.buyer !== bundleBuyers[0].primaryClaim ||
         artifact.raw.seller !== bundleSellers[0].primaryClaim)) return false;
    try {
      if (referenceHash(artifact, want.contentHash) !== want.contentHash) return false;
      if (artifact.kind === "dacs-1-listing") {
        const listing = await verifyReferencedListing(artifact, resolveKey);
        if (listing?.contentHash !== want.contentHash) return false;
        if (artifact.rigAnchor && (demosSigningIdentity(listing.sellerClaim) !== demosSigningIdentity(bundleSellers[0].primaryClaim) ||
            !exactListingTuple({ ...verification.bundle?.listingRef }, artifact.raw))) return false;
      }
    } catch {
      return false;
    }
  }
  const partyClaims = new Set((verification.bundle?.parties ?? []).map((p) => p.primaryClaim));
  const checks = await Promise.all(
    artifacts.map((a) => verifyReferencedArtifactSignature(a, partyClaims, resolveKey)),
  );
  return checks.every(Boolean);
}

/** Resolve cancellation terms only from the exact listing pinned by a strict legacy bundle. */
export function verifiedListingTerms(
  verification: BundleVerification | null | undefined,
  artifacts: ResolvedArtifact[],
  refsVerified: boolean,
): Record<string, unknown> | undefined {
  const ref = verification?.bundle?.listingRef;
  if (!refsVerified || !ref) return undefined;
  const artifact = artifacts.find((candidate) => candidate.kind === "dacs-1-listing");
  if (!artifact) return undefined;
  const scope = stripSignature(artifact.raw) as Record<string, unknown>;
  const listingId = typeof scope.listingId === "string" ? scope.listingId
    : typeof scope.serviceId === "string" ? scope.serviceId : "";
  const rawVersion = scope.listingVersion !== undefined ? scope.listingVersion : scope.version;
  const version = rawVersion === undefined
    ? 1
    : typeof rawVersion === "number" && Number.isSafeInteger(rawVersion) && rawVersion > 0
      ? rawVersion
      : null;
  if (version === null) return undefined;
  try {
    if (listingId !== ref.listingId || version !== ref.version || referenceHash(artifact, ref.contentHash) !== ref.contentHash) return undefined;
  } catch {
    return undefined;
  }
  return scope.terms && typeof scope.terms === "object" && !Array.isArray(scope.terms)
    ? scope.terms as Record<string, unknown>
    : undefined;
}
