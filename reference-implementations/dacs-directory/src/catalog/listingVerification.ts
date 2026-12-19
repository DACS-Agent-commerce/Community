import type { AnchorRecord } from "./chain.js";
import { matchesListingCreate } from "./rigListingCreate.js";
import { listingNetworkPin } from "./rig.js";
import { canonicalize, contentHash, stripSignature } from "./canonical.js";
import { legacyCanonicalize, legacyListingHash } from "./legacyListingHash.js";
import {
  ARTIFACT_SEPARATORS,
  isComponentSignature,
  isListing,
  isListingDraft,
  isVerificationMethod,
  readListingArtifact,
  verifyComponentSignature,
  type IdentityBundle,
  type LegacyMvpListing,
  type Listing,
} from "@kynesyslabs/dacs/artifacts";
// This module reaches the browser bundle (VerifyDeal → bundlePolicy). The
// SDK's identity barrel also loads its domain-claim and job-ID modules, whose
// node:util/node:crypto names the browser shims do not provide, so import the
// leaf module. test/client-bundle-imports.test.ts pins this for every client
// entry.
import { identityBundleHash } from "../../vendor/dacs-sdk/dist/identity/bundle.js";
import { sameCanonicalClaimIdentity } from "../../vendor/dacs-sdk/dist/identity/claimReference.js";
import { isHistoricalListing } from "./legacyListingShape.js";
import { negotiationBandFloorError } from "./negotiationBandFloor.js";
import { isDirectoryListingShape, listingSellerEndpoint } from "./listingShape.js";
import {
  canonicalSigningIdentity,
  resolvePrimaryClaimKey,
  resolveDemosPrimaryClaimKey,
  sameResolvedPrimaryClaim,
  verifyPrimaryClaimSignature,
  verifyResolvedPrimaryClaimSignature,
  type ResolvedPrimaryClaimKey,
  type ResolvePrimaryClaimKey,
} from "./primaryClaimKey.js";
import { canonicalSignatureBytes, importLegacySignatureValue, legacySignatureBytes, presentationSignatureBytes } from "./signatureValue.js";
import type { RevocationBinding } from "./types.js";

export { listingSellerEndpoint };

const SEPARATOR = "dacs-listing:v1:";
/** DACS-1 LR-2: the canonical form (signature omitted) of a listing is at most 16 KB. */
export const MAX_LISTING_CANONICAL_BYTES = 16_384;

/** Compute a stored Listing hash, optionally matching an already authenticated pin; does not verify signatures. */
export function storedListingHash(raw: Record<string, unknown>, expectedHash?: string): string {
  const scope = stripSignature(raw);
  if (expectedHash !== undefined) {
    try { if (legacyListingHash(scope) === expectedHash) return expectedHash; } catch { /* Current scopes may contain fractions. */ }
  }
  const value = record(raw.signature)?.value;
  return "dacsVersion" in raw && !(typeof value === "string" && /^[0-9a-f]{128}$/.test(value))
    ? contentHash(scope) : legacyListingHash(scope);
}

interface VerifiedListingBase {
  scope: Record<string, unknown>;
  contentHash: string;
  signer: string;
  sellerClaim: string;
}

export type VerifiedListing =
  | VerifiedListingBase & { listing: Listing; profile: "dacs-v0.1" }
  | VerifiedListingBase & { listing: LegacyMvpListing; profile: "legacy-sdk-v0.1" };

export type ListingVerificationFailureCode =
  | "NORMATIVE_LISTING_INVALID"
  | "VERIFICATION_METHOD_INVALID"
  | "LISTING_SIGNATURE_INVALID"
  | "IDENTITY_PRESENTATION_INVALID"
  | "LEGACY_LISTING_INVALID";

export type ListingVerificationResult =
  | { ok: true; value: VerifiedListing }
  | { ok: false; code: ListingVerificationFailureCode };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

// Directory catalog profile: the rules this catalog keeps on top of the pinned
// SDK reader's isListing. They only ever refuse, and run after isListing has
// accepted the artifact (with the pinned compatibility patch). They are not
// the whole reader: the identity presentation also accepts the earlier
// publisher's wallet hex and padded Base64 (README, "Listings that /register
// published"). Procurement remains outside this reader profile until
// reconciliation can resolve the publisher as buyer and attribute supplier
// history to the agreement seller.
const PHASES = new Set([
  "vet-credentials", "negotiate-fixed-price", "negotiate-rfq", "negotiate-sealed-envelope",
  "commit-agreement", "commit-payee-bound-agreement",
  "pay-evm-erc20", "pay-solana-spl", "pay-cross-chain-htlc", "pay-cross-chain-liquidity-tank", "pay-ap2", "pay-x402", "pay-dem",
  "deliver-storage-program", "deliver-entitlement", "deliver-attested-payload", "rate",
]);
/** DACS-4 PricingSpec auction `selectionRule`: a closed enum plus content-hash-bound rule refs. */
const SELECTION_RULES = new Set(["lowest-price", "highest-price", "first-acceptable"]);
const validSelectionRule = (value: unknown): boolean =>
  typeof value === "string" && (SELECTION_RULES.has(value) || /^rule-ref:[0-9a-f]{64}:\S+$/.test(value));

// NOTE (open-world listing shape): the directory does NOT reject a listing that carries
// unknown top-level fields. §11.1.2 (additivity) lets a later minor add top-level listing
// fields, and the older-reads-newer contract (CORE.md) requires an older reader to consume a
// newer-minor artifact correctly; SIG-5 (preserve-unknown) is the mechanism that makes that
// safe — a verifier MAY ignore the *meaning* of unknown fields but MUST preserve them (it must
// not strip them from the signed content). This validator only reads the recognised fields
// below, so unknown fields are neither indexed nor interpreted, and verifyListing() hashes the
// whole scope (contentHash) so they remain signature-bound — a field injected after signing
// still fails the hash. A closed top-level
// allowlist here would reject every listing produced under the first minor that adds a
// top-level field, breaking forward compatibility.

function validPriceTerm(value: unknown): boolean {
  const term = record(value);
  return Boolean(term && typeof term.amount === "string" && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(term.amount) &&
    Number.isFinite(Number(term.amount)) && Number(term.amount) > 0 && typeof term.currency === "string" && term.currency.length > 0 && term.currency.length <= 64 &&
    (term.unit === undefined || (typeof term.unit === "string" && term.unit.length > 0 && term.unit.length <= 64)));
}

/** A negotiable band whose lower bound rounds to zero can never be agreed (DACS-3 §8.5.2). */
function negotiableFloorIsPositive(pricing: Record<string, unknown>): boolean {
  const centre = record(pricing.bandCenter);
  return typeof centre?.amount === "string" && typeof pricing.minPct === "number" &&
    negotiationBandFloorError({ amount: centre.amount }, pricing.minPct) === undefined;
}

function withinDirectoryProfile(listing: Record<string, unknown>): boolean {
  const seller = record(listing.seller);
  const offering = record(listing.offering);
  const pricing = record(listing.pricing);
  const terms = record(listing.terms);
  const pipeline = Array.isArray(listing.pipeline) ? listing.pipeline.map(record) : [];
  const pricingOk = pricing?.kind === "fixed" ? validPriceTerm(pricing.price)
    : pricing?.kind === "negotiable" ? validPriceTerm(pricing.bandCenter) && negotiableFloorIsPositive(pricing)
      : pricing?.kind === "auction" ? (!pricing.reservePrice || validPriceTerm(pricing.reservePrice)) && validSelectionRule(pricing.selectionRule)
        : pricing?.kind === "metered" ? validPriceTerm(pricing.unitPrice) &&
          typeof pricing.unit === "string" && pricing.unit.length > 0 && pricing.unit.length <= 64 &&
          (pricing.minTotal === undefined || validPriceTerm(pricing.minTotal)) : false;
  const negotiationIndex = pipeline.findIndex((step) => typeof step?.kind === "string" && step.kind.startsWith("negotiate-"));
  const conflictOfLawsRule = terms?.conflictOfLawsRule;
  return pricingOk && pipeline.every((step) => typeof step?.kind === "string" && PHASES.has(step.kind)) &&
    // VPC-1/2: vet authorization precedes negotiation.
    pipeline.every((step, index) => step?.kind !== "vet-credentials" || index < negotiationIndex) &&
    // A sealed-envelope step's selectionRule is authoritative and the auction PricingSpec's must equal it.
    pipeline.every((step) => step?.kind !== "negotiate-sealed-envelope" ||
      (validSelectionRule(record(step.parameters)?.selectionRule) && record(step.parameters)?.selectionRule === pricing?.selectionRule)) &&
    typeof offering?.category === "string" && /^[a-z0-9.-]{1,64}$/.test(offering.category) &&
    (seller?.publicEndpoint === undefined || listingSellerEndpoint(seller.publicEndpoint) !== undefined) &&
    (typeof conflictOfLawsRule !== "string" || !conflictOfLawsRule.startsWith("rule-ref:") || /^rule-ref:\S+$/.test(conflictOfLawsRule));
}
function verificationMethodFailure(raw: Record<string, unknown>): boolean {
  const offering = record(raw.offering);
  const deliverable = record(offering?.deliverable);
  const method = deliverable?.verificationMethod;
  if (method !== undefined && !isVerificationMethod(method)) return true;
  const requiresMethod = Array.isArray(raw.pipeline) && raw.pipeline.some((step) =>
    record(step)?.kind === "deliver-attested-payload");
  return requiresMethod && (
    deliverable?.kind !== "attested-payload" || !isVerificationMethod(method)
  );
}

function invalid(
  code: ListingVerificationFailureCode,
): ListingVerificationResult {
  return { ok: false, code };
}

/**
 * DACS-1 §6.3.2 per-claim presentation by the presenting claim: the entry
 * whose `ref` has the CF-3 identity of `presentedBy` (advisory parameters do
 * not matter), verified under that claim's key over the same
 * bundle-presentation bytes the SDK reader signs. The
 * Standard leaves this bare signature's encoding open. Directory and its SDK
 * adapter accept Base64URL, historical wallet hex and the pinned Standard
 * vector's padded Base64 (presentationSignatureBytes). The
 * spelling is signed Listing scope, so the Listing signature fixes it.
 */
export async function verifyIdentityPresentation(
  identity: Record<string, unknown>,
  presentedBy: string,
  resolveKey: ResolvePrimaryClaimKey,
  hashScope = contentHash,
): Promise<ResolvedPrimaryClaimKey | null> {
  const presentation = record(identity.presentation);
  if (presentation?.kind !== "per-claim" || !Array.isArray(presentation.signatures)) return null;
  const presenter = canonicalSigningIdentity(presentedBy);
  const entry = presentation.signatures.map(record).find((item) =>
    typeof item?.ref === "string" && canonicalSigningIdentity(item.ref) === presenter);
  const sig = presentationSignatureBytes(entry?.signature);
  if (!sig) return null;
  // §6.3.2 bundle_hash omits only `presentation`; a top-level `signature`
  // member is bundle content, unlike in contentHash.
  const message = Buffer.from(
    `dacs-bundle-presentation:v1:${hashScope === contentHash
      ? identityBundleHash(identity as unknown as IdentityBundle)
      : hashScope(Object.fromEntries(Object.entries(identity).filter(([key]) => key !== "presentation")))}`,
    "utf8",
  );
  return verifyPrimaryClaimSignature(message, sig, presentedBy, "ed25519", resolveKey);
}

/**
 * Verify either a current normative Listing or the SDK's explicit legacy-MVP
 * read profile. Current artifacts never fall back to legacy interpretation.
 * Fails closed: an artifact that cannot be canonicalized or hashed (for
 * example a member with no canonical form, such as JSON 1e400) is invalid.
 */
export async function verifyListingResult(
  raw: Record<string, unknown>,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<ListingVerificationResult> {
  try {
    // Own the artifact before any await. A key resolver runs caller code that
    // can mutate `raw`; the verified hash, scope and returned Listing must be
    // the bytes that were checked.
    return await verifyListingArtifact(structuredClone(raw), resolveKey);
  } catch {
    return invalid("dacsVersion" in raw ? "NORMATIVE_LISTING_INVALID" : "LEGACY_LISTING_INVALID");
  }
}

// The SDK draft gate has the same schema and pipeline checks without a size
// decision. Restore its signed-envelope and signer authorization checks here;
// the frozen profile measures the original scope with its own serializer.
function isFrozenListing(value: unknown): value is Listing {
  const raw = record(value);
  if (!raw) return false;
  const { signature, ...scope } = raw;
  return isListingDraft(scope) && isComponentSignature(signature) &&
    scope.seller.identity.claims.some((claim) => sameCanonicalClaimIdentity(claim.ref, signature.signer));
}

/** The serializer that measures a scope and the hash that signatures cover; they always come from the same profile. */
interface ScopeProfile {
  canonicalize: (scope: Record<string, unknown>) => string;
  hashScope: typeof contentHash;
  validateListing: typeof isListing;
}
const CURRENT_PROFILE: ScopeProfile = { canonicalize, hashScope: contentHash, validateListing: isListing };
const FROZEN_PROFILE: ScopeProfile = { canonicalize: legacyCanonicalize, hashScope: legacyListingHash, validateListing: isFrozenListing };

async function verifyListingArtifact(
  raw: Record<string, unknown>,
  resolveKey: ResolvePrimaryClaimKey,
  { canonicalize: serializeScope, hashScope, validateListing }: ScopeProfile = CURRENT_PROFILE,
  pinnedByCreate = false,
): Promise<ListingVerificationResult> {
  // Check before either serializer or legacy verification can admit a listing.
  const rig = listingNetworkPin();
  const profile = record(raw.profile);
  const designations = [raw, profile, record(raw.networkBinding)];
  if (!rig && designations.some(fields => fields?.kind === "rig" || fields?.network === "rig" ||
      (typeof fields?.pinVersion === "string" && fields.pinVersion.startsWith("rig/")))) {
    return invalid("NORMATIVE_LISTING_INVALID");
  }
  if (rig) {
    // The SDK's "demos-testnet" designation belongs only to the independently
    // verified CREATE metadata, never to the signed Listing itself.
    const hasSignedPin = raw.pinVersion === rig.pinVersion || profile?.pinVersion === rig.pinVersion;
    if ((!pinnedByCreate && !hasSignedPin) || designations.some(fields =>
      (fields?.pinVersion !== undefined && fields.pinVersion !== rig.pinVersion) ||
      (fields?.chainIdentity !== undefined && fields.chainIdentity !== rig.chainIdentity) ||
      (fields?.network !== undefined && fields.network !== "rig") ||
      (fields?.kind !== undefined && fields.kind !== "rig"))) {
      return invalid("NORMATIVE_LISTING_INVALID");
    }
  }
  if (raw.signatures !== undefined) return invalid("LISTING_SIGNATURE_INVALID");
  // Select the profile before validating it. A failed current artifact must
  // never acquire the looser legacy contract by adding draft SDK fields.
  if ("dacsVersion" in raw) {
    if (!isDirectoryListingShape(raw, validateListing)) {
      return invalid(verificationMethodFailure(raw)
        ? "VERIFICATION_METHOD_INVALID"
        : "NORMATIVE_LISTING_INVALID");
    }
    if (!withinDirectoryProfile(raw)) return invalid("NORMATIVE_LISTING_INVALID");
    const scope = stripSignature(raw) as Record<string, unknown>;
    if (Buffer.byteLength(serializeScope(scope), "utf8") > MAX_LISTING_CANONICAL_BYTES) return invalid("NORMATIVE_LISTING_INVALID");
    const listing = raw as unknown as Listing;
    // The key that verified the signature is the signer; it is never looked up again.
    const verifiedKey: { signer?: ResolvedPrimaryClaimKey } = {};
    const signatureVerdict = await verifyComponentSignature(
      raw,
      ARTIFACT_SEPARATORS.Listing,
      {
        isSignerAuthorized: (_artifact, signature) =>
          listing.seller.identity.claims.some((claim) =>
            canonicalSigningIdentity(claim.ref) === canonicalSigningIdentity(signature.signer)),
        resolvePublicKey: async (signature) => {
          const resolved = await resolvePrimaryClaimKey(
            signature.signer,
            signature.algorithm,
            resolveKey,
          );
          if (resolved) verifiedKey.signer = resolved;
          return resolved;
        },
        verify: ({ signedBytes, signature, publicKey }) => {
          const decoded = canonicalSignatureBytes(signature.value);
          return Boolean(
            decoded && verifyResolvedPrimaryClaimSignature(
              hashScope === contentHash ? signedBytes : Buffer.from(SEPARATOR + hashScope(stripSignature(raw))),
              decoded,
              publicKey,
            ),
          );
        },
      },
    );
    const verifiedSigner = verifiedKey.signer;
    if (signatureVerdict.status !== "valid" || !verifiedSigner) {
      return invalid("LISTING_SIGNATURE_INVALID");
    }
    const identity = listing.seller.identity as unknown as Record<string, unknown>;
    const verifiedSeller = await verifyIdentityPresentation(
      identity,
      listing.seller.identity.presentedBy,
      resolveKey,
      hashScope,
    );
    if (!verifiedSeller) return invalid("IDENTITY_PRESENTATION_INVALID");
    return {
      ok: true,
      value: {
        listing,
        scope,
        contentHash: hashScope(scope),
        signer: verifiedSigner.canonicalClaim,
        sellerClaim: verifiedSeller.canonicalClaim,
        profile: "dacs-v0.1",
      },
    };
  }

  // The historical Directory also wrote a structured envelope. Validate its
  // exact unsigned legacy body before authenticating the original envelope.
  // The SDK refuses to canonicalize some stored programs, which is a refusal here, not a throw.
  let scope: Record<string, unknown>;
  try { scope = stripSignature(raw); } catch { return invalid("LEGACY_LISTING_INVALID"); }
  const readable = (typeof raw.signature === "object" || typeof raw.signature === "string") && isHistoricalListing(scope)
    ? { compatibility: "legacy-mvp" as const, listing: scope }
    : readListingArtifact(raw);
  if (!readable || readable.compatibility !== "legacy-mvp") {
    return invalid("LEGACY_LISTING_INVALID");
  }
  const listing = readable.listing;
  const signature = raw.signature;
  // Early SDK listings stored only the Ed25519 value. Their signer is still
  // unambiguous because agentId is inside the signed scope and is also checked
  // against the substrate owner by the indexer.
  const s: Record<string, unknown> = typeof signature === "string"
    ? { algorithm: "ed25519", signer: listing.agentId, value: signature }
    : signature && typeof signature === "object" && !Array.isArray(signature)
      ? signature as Record<string, unknown>
      : {};
  if (
    s.algorithm !== "ed25519" ||
    typeof s.signer !== "string" ||
    typeof s.value !== "string"
  ) return invalid("LISTING_SIGNATURE_INVALID");
  // Draft SDK listings predate SIG-6; this profile is read through the legacy decoder only.
  const sig = legacySignatureBytes(s.value);
  if (!sig) return invalid("LISTING_SIGNATURE_INVALID");
  const hash = legacyListingHash(scope);
  const message = Buffer.from(SEPARATOR + hash, "utf8");
  const verifiedSigner = await verifyPrimaryClaimSignature(
    message, sig, s.signer, s.algorithm, resolveKey,
  );
  const verifiedAgent = await resolvePrimaryClaimKey(listing.agentId, s.algorithm, resolveKey);
  if (!verifiedSigner || !verifiedAgent || !sameResolvedPrimaryClaim(verifiedSigner, verifiedAgent)) {
    return invalid("LISTING_SIGNATURE_INVALID");
  }
  return {
    ok: true,
    value: {
      listing,
      scope,
      contentHash: hash,
      signer: verifiedSigner.canonicalClaim,
      sellerClaim: verifiedSigner.canonicalClaim,
      profile: "legacy-sdk-v0.1",
    },
  };
}

export async function verifyListing(
  raw: Record<string, unknown>,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<VerifiedListing | null> {
  const result = await verifyListingResult(raw, resolveKey);
  return result.ok ? result.value : null;
}

/** Native reads may also carry a profile binding from the settled CREATE.
 * A loose document or user-provided locator alone never grants that authority. */
export async function verifyAnchoredListingResult(
  anchor: AnchorRecord, address: string, createProof?: string,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<ListingVerificationResult> {
  const rig = listingNetworkPin();
  const binding = record(anchor.metadata?.networkBinding);
  if (!rig && typeof binding?.pinVersion === "string" && binding.pinVersion.startsWith("rig/")) {
    return invalid("NORMATIVE_LISTING_INVALID");
  }
  if (rig && (createProof !== undefined || anchor.metadata?.networkBinding !== undefined)) {
    try {
      if (createProof && matchesListingCreate(rig, address, anchor, createProof)) {
        return await verifyListingArtifact(structuredClone(anchor.data), resolveKey, CURRENT_PROFILE, true);
      }
    } catch { /* malformed anchor */ }
    return invalid("NORMATIVE_LISTING_INVALID");
  }
  return verifyStoredListingResult(anchor.data, address, resolveKey);
}

/** Separate from signed bytes. Only the native read and settled scan supply these fields. */
export interface ListingReference {
  raw: Record<string, unknown>;
  locator?: string;
  rigAnchor?: Omit<AnchorRecord, "data" | "acl"> & { createProof?: string };
}

export async function verifyReferencedListing(
  { raw, locator, rigAnchor }: ListingReference,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<VerifiedListing | null> {
  if (rigAnchor !== undefined) {
    if (!locator || !listingNetworkPin() || !rigAnchor) return null;
    // Bind the proof to the very bytes checked against the deal's content hash.
    const result = await verifyAnchoredListingResult({ ...rigAnchor, data: raw }, locator, rigAnchor.createProof, resolveKey);
    return result.ok ? result.value : null;
  }
  return locator ? verifyStoredListing(raw, locator, resolveKey) : verifyListing(raw, resolveKey);
}

/**
 * Read immutable history without weakening SIG-6 admission. Only an operator's
 * out-of-band pre-upgrade inventory can select the old Directory hex importer;
 * artifact fields and timestamps never grant hex-import authority. Canonical
 * Base64URL stored Listings may authenticate either supported hash profile;
 * both the Listing and its embedded presentation must verify with that profile.
 * Pins bind the exact native pointer, unsigned hash, seller and listing tuple.
 * Every read still verifies the complete current schema, the Listing signature
 * and the identity presentation. The pin's declared encoding applies to the
 * Listing signature only; a hex presentation needs no pin.
 */
export async function verifyStoredListing(
  raw: Record<string, unknown>,
  nativeAddress: string,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<VerifiedListing | null> {
  const result = await verifyStoredListingResult(raw, nativeAddress, resolveKey);
  return result.ok ? result.value : null;
}

/** verifyStoredListing with the admission code of the stored artifact when nothing imports it. */
export async function verifyStoredListingResult(
  raw: Record<string, unknown>,
  nativeAddress: string,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<ListingVerificationResult> {
  const signature = record(raw.signature);
  if (!("dacsVersion" in raw)) return verifyListingResult(raw, resolveKey);
  if (canonicalSignatureBytes(signature?.value)) {
    try {
      // Own the stored artifact across both profile attempts and resolver awaits.
      const snapshot = structuredClone(raw);
      const current = await verifyListingResult(snapshot, resolveKey);
      if (current.ok) return current;
      const historical = await verifyListingArtifact(snapshot, resolveKey, FROZEN_PROFILE);
      return historical.ok ? historical : current;
    } catch { return invalid("NORMATIVE_LISTING_INVALID"); }
  }
  const imported = await importPinnedListing(raw, signature, nativeAddress, resolveKey);
  return imported ? { ok: true, value: imported } : verifyListingResult(raw, resolveKey);
}

async function importPinnedListing(
  raw: Record<string, unknown>,
  signature: Record<string, unknown> | null,
  nativeAddress: string,
  resolveKey: ResolvePrimaryClaimKey,
): Promise<VerifiedListing | null> {
  if (!/^stor-[0-9a-f]{40}$/.test(nativeAddress)) return null;
  const configured = process.env.DACS_HISTORICAL_LISTING_IMPORTS;
  if (!configured || Buffer.byteLength(configured, "utf8") > 65_536) return null;
  try {
    const pins = record(JSON.parse(configured));
    if (!pins || Object.keys(pins).length > 256 || !Object.hasOwn(pins, nativeAddress)) return null;
    const pin = record(pins[nativeAddress]);
    if (!pin || pin.encoding !== "lowercase-hex" || typeof pin.contentHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(pin.contentHash) || typeof pin.sellerPrimaryClaim !== "string" ||
        pin.listingId !== raw.listingId || pin.listingVersion !== raw.listingVersion) return null;
    const value = typeof signature?.value === "string"
      ? importLegacySignatureValue(signature.value, "lowercase-hex") : null;
    if (!value) return null;
    // Only the unsigned envelope changes in memory. Keep the native bytes,
    // signed scope and pinned hash intact; never re-sign or write a replacement.
    const result = await verifyListingArtifact(structuredClone({ ...raw, signature: { ...signature, value } }), resolveKey, FROZEN_PROFILE);
    const verified = result.ok ? result.value : null;
    return verified && verified.contentHash === pin.contentHash &&
      verified.sellerClaim === pin.sellerPrimaryClaim && verified.signer === pin.sellerPrimaryClaim
      ? verified : null;
  } catch {
    return null;
  }
}

/** A bogus candidate must never shadow another valid owner-signed marker. */
export async function hasValidListingRevocation(
  candidateRefs: string[],
  listing: VerifiedListing,
  expectedVersion: number,
  readCandidate: (ref: string) => Promise<Record<string, unknown> | null>,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<boolean> {
  return Boolean(await findValidListingRevocation(
    candidateRefs,
    listing,
    expectedVersion,
    readCandidate,
    resolveKey,
  ));
}

/** Encode the delimiter-bearing ClaimReference segment required by CF-4. */
export function revocationLogicalAddress(
  sellerPrimaryClaim: string,
  listingId: string,
  listingVersion: number,
): string {
  const encodedClaim = sellerPrimaryClaim.replace(
    /[:?&=%]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `dacs1-revoked:${encodedClaim}:${listingId}:v${listingVersion}`;
}

/** RB-2: keep exact `presentedBy` bytes (including CF-3 parameters) and their CF-4 address. */
export function revocationSellerClaim(listing: VerifiedListing): string {
  return listing.profile === "dacs-v0.1"
    ? listing.listing.seller.identity.presentedBy
    : listing.sellerClaim;
}

/** Per-listing, per-pass candidate bound; each may check cached and current bytes. */
export const REVOCATION_VERIFICATIONS_PER_PASS = 16;

/** Candidates examined by one call: unreadable ones are retried later, rejected ones were read and failed RB-4. */
export interface RevocationCandidateProgress {
  unread: string[];
  rejected: string[];
}

/**
 * Fully verify discovered candidates, in the given order and at most `limit`
 * of them, and return the RB-2 binding this catalog can publish. A bogus
 * candidate never shadows a later valid marker; unexamined candidates are
 * left for a later call. When the first reader supplies cached observations,
 * a failed check must use the current reader before recording a rejection.
 * This bounds work to `limit` current reads and at most `2 * limit` checks.
 */
export async function findValidListingRevocation(
  candidateRefs: string[],
  listing: VerifiedListing,
  expectedVersion: number,
  readCandidate: (ref: string) => Promise<Record<string, unknown> | null>,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
  progress: RevocationCandidateProgress = { unread: [], rejected: [] },
  limit = REVOCATION_VERIFICATIONS_PER_PASS,
  readCurrentCandidate?: (ref: string) => Promise<Record<string, unknown> | null>,
): Promise<RevocationBinding | null> {
  for (const ref of [...new Set(candidateRefs)].slice(0, limit)) {
    let candidate = await readCandidate(ref);
    let markerHash = candidate ? await authenticatedRevocationHash(candidate, listing, expectedVersion, resolveKey) : null;
    if (!markerHash && readCurrentCandidate) {
      candidate = await readCurrentCandidate(ref);
      markerHash = candidate ? await authenticatedRevocationHash(candidate, listing, expectedVersion, resolveKey) : null;
    }
    if (!candidate) {
      progress.unread.push(ref);
      continue;
    }
    if (!markerHash) {
      progress.rejected.push(ref);
      continue;
    }
    const scope = stripSignature(candidate);
    const sellerPrimaryClaim = revocationSellerClaim(listing);
    return {
      sellerPrimaryClaim,
      listingId: String(scope.listingId),
      listingVersion: expectedVersion,
      listingContentHash: listing.contentHash,
      logicalAddress: revocationLogicalAddress(sellerPrimaryClaim, String(scope.listingId), expectedVersion),
      markerAnchor: { kind: "storage-program", locator: ref },
      markerContentHash: markerHash,
    };
  }
  return null;
}

/** The title a verified Listing shows in lookups, whichever profile it was read under. */
export function listingTitle(listing: VerifiedListing): string {
  return listing.profile === "dacs-v0.1" ? listing.listing.offering.title : listing.listing.name;
}

export function ownerClaim(owner: string | undefined): string | null {
  const hex = owner?.match(/([0-9a-fA-F]{64})$/)?.[1];
  return hex ? `did:demos:agent:${hex.toLowerCase()}` : null;
}

/** Verify a tuple-bound withdrawal under either supported hash with canonical SIG-6 encoding. */
export async function verifyListingRevocation(
  raw: Record<string, unknown>,
  listing: VerifiedListing,
  expectedVersion: number,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<boolean> {
  return (await authenticatedRevocationHash(raw, listing, expectedVersion, resolveKey)) !== null;
}

/**
 * Whether a withdrawal marker is signed by the key its own `signature.signer` names, under either
 * supported hash with canonical SIG-6 encoding. It does not bind the marker to a Listing:
 * verifyListingRevocation still decides that. Used to keep forged markers out of stores that are
 * filled before their Listing is known.
 */
export async function selfSignedListingRevocation(
  raw: Record<string, unknown>,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<boolean> {
  let scope: Record<string, unknown>;
  try { scope = stripSignature(raw); } catch { return false; }
  const signature = raw.signature;
  if (!signature || typeof signature !== "object" || Array.isArray(signature)) return false;
  const s = signature as Record<string, unknown>;
  if (s.algorithm !== "ed25519" || typeof s.signer !== "string" || typeof s.value !== "string") return false;
  const sig = canonicalSignatureBytes(s.value);
  if (!sig) return false;
  for (const hashScope of [contentHash, legacyListingHash]) {
    let hash: string;
    try { hash = hashScope(scope); } catch { continue; }
    if (await verifyPrimaryClaimSignature(
      Buffer.from(`dacs-revocation:v1:${hash}`, "utf8"), sig, s.signer, s.algorithm, resolveKey,
    )) return true;
  }
  return false;
}

async function authenticatedRevocationHash(
  raw: Record<string, unknown>,
  listing: VerifiedListing,
  expectedVersion: number,
  resolveKey: ResolvePrimaryClaimKey,
): Promise<string | null> {
  let scope: Record<string, unknown>;
  try { scope = stripSignature(raw); } catch { return null; }
  if (
    scope.listingId !== (listing.scope.listingId ?? listing.scope.serviceId) ||
    // Enforce RB-1's SDK numeric profile even when discovery is bypassed or
    // the caller supplies an unvalidated expectedVersion. Hashing is not validation.
    !Number.isSafeInteger(scope.listingVersion) || Number(scope.listingVersion) < 1 ||
    scope.listingVersion !== expectedVersion ||
    typeof scope.listingContentHash !== "string" ||
    scope.listingContentHash.toLowerCase() !== listing.contentHash ||
    // DACS-1 types revokedAt as a number; CORE §B.2 bounds only its magnitude.
    typeof scope.revokedAt !== "number" || !(Math.abs(scope.revokedAt) <= Number.MAX_SAFE_INTEGER)
  ) return null;
  const signature = raw.signature;
  if (!signature || typeof signature !== "object" || Array.isArray(signature)) return null;
  const s = signature as Record<string, unknown>;
  if (
    s.algorithm !== "ed25519" || typeof s.signer !== "string" ||
    typeof s.value !== "string"
  ) return null;
  // RB-1 compares signer references, not just their resolved keys. Keep CF-3
  // parameters from the original Listing envelope for current-profile markers.
  if (listing.profile === "dacs-v0.1" && s.signer !== listing.listing.signature.signer) return null;
  // A marker is a current-profile artifact whatever the listing's profile: SIG-6 applies.
  const sig = canonicalSignatureBytes(s.value);
  if (!sig) return null;
  const verifiedEnvelopeSigner = await resolvePrimaryClaimKey(s.signer, s.algorithm, resolveKey);
  if (!verifiedEnvelopeSigner) return null;
  // Authenticate the entire scope and carry the exact hash into the binding.
  for (const hashScope of [contentHash, legacyListingHash]) {
    let hash: string;
    try { hash = hashScope(scope); } catch { continue; }
    const verifiedSigner = await verifyPrimaryClaimSignature(
      Buffer.from(`dacs-revocation:v1:${hash}`, "utf8"), sig, listing.signer, s.algorithm, resolveKey,
    );
    if (verifiedSigner && sameResolvedPrimaryClaim(verifiedSigner, verifiedEnvelopeSigner)) return hash;
  }
  return null;
}
