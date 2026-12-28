/**
 * The indexer — turns a Registration into a verified SellerRecord.
 *
 * Nothing is taken on trust:
 *  - listings are read from chain, signature-verified, owner-bound and checked
 *    against any well-known content-hash declaration;
 *  - CCI badges are resolved from the on-chain GCR (dacs-sdk #13), never from
 *    the registration payload;
 *  - every registered deal's AttestationBundle is dereferenced from chain and
 *    verified with required-party coverage plus referenced-artifact signatures
 *    and hash integrity.
 *
 * The catalog then serves these as §6.3.6 summaries with `reputationHint`s —
 * advisory by spec; browser verification repeats cryptographic checks but does
 * not independently prove chain inclusion while RPC bytes traverse the server.
 */
import { ownArray } from "./scanState.js";
import { listingVersionHolds, type SettledWrites } from "./listingVersions.js";
// Pure vendored subpaths only; no substrate client dependency.
import { ed25519Verify, publicKeyFromRaw } from "@kynesyslabs/dacs/crypto";
import { contentHash, storedValueHash } from "./canonical.js";
import { legacyListingHash } from "./legacyListingHash.js";
import { usesCurrentBundleProfile } from "./bundleProfile.js";
import { parseCciRecord } from "@kynesyslabs/dacs/identity";
import { isLegacyMvpAttestationBundle } from "@kynesyslabs/dacs/artifacts";
// verifyBundleCore is exported from the SDK's agent barrel, but that barrel
// also re-exports createAgent/Agent.js, which pulls in the substrate/bridge
// dependency chain (rubic-sdk → cetus-sui-clmm-sdk → a broken @mysten/bcs
// import) and breaks the production webpack build. Reach into the leaf
// module directly to keep this file free of the substrate client.
import { verifyBundleCore } from "../../vendor/dacs-sdk/dist/agent/verifyBundleCore.js";
import { readAnchor, readAnchorRecord, readAnchorResult } from "./chain.js";
import { listingEvidence } from "./indexedListing.js";
import { gcrGetIdentities } from "./gcr.js";
import {
  findValidListingRevocation,
  revocationSellerClaim,
  ownerClaim,
  REVOCATION_VERIFICATIONS_PER_PASS,
  verifyReferencedListing,
  verifyAnchoredListingResult,
  listingSellerEndpoint,
  type RevocationCandidateProgress,
} from "./listingVerification.js";
import { summaryPublicationRefusal } from "./discovery.js";
import { DIRECTORY_TRANSACTION_READINESS } from "./inspection.js";
import { decideListingNotice, listingDiagnosticCoordinates, type ListingAnchorEvidence } from "./listingAdmission.js";
import { canonicalDemosAgentClaim, canonicalSigningIdentity } from "./claimRef.js";
import { resolveDemosPrimaryClaimKey } from "./primaryClaimKey.js";
import { listingPresentation } from "./listingMetadata.js";
import { isListingRevocationCandidate } from "./scan.js";
import { ownerSignedRegistration } from "./registrationSig.js";
import {
  artifactAnchorTime,
  clearListingRejection,
  retainVerifiedListingVersion,
  listingRejectionNoticeCode,
  pruneRegistrationListingRejections,
  hasPendingOwnerRevocationCandidate,
  hasPendingRevocationCandidates,
  savedListingDeclarations,
  observedRevocationCandidate,
  retainedListingRevocation,
  retainListingRevocation,
  isOwnerCarriedRevocationCandidate,
  hasPendingCarriedRevocationCandidate,
  hasIncompleteWellKnownWithdrawal,
  boundWellKnownRevocations,
  wellKnownWithdrawalRevision,
  admitWellKnownRevocationCandidates,
  nextRevocationCandidates,
  resolveProgramAddress,
  loadScanState,
  recordListingRejection,
  recordRevocationProgress,
  recoverMissingWithdrawalMarkerRead,
  type ListingRejectionCode,
  throwIfInfrastructureError,
} from "./store.js";
import { deriveSellerReputation, isNeutralCancellation } from "./reputation.js";
import { UNAVAILABLE_TESTNET_METRICS, observedOutcomesLabel } from "./testnetMetricPolicy.js";
import { makeCommitmentContext, type CommitmentContext } from "./commitmentContext.js";
import { verifyListingCommitment, type CommitmentVerifier, type ListingEvidence } from "./commitmentFinality.js";
import { agreementPrice, buildCurrentEvidenceGraph, type EvidenceGraph } from "./evidenceGraph.js";
import { agreementRail } from "./agreementMetadata.js";
import { legacyCopyCanVerifyRefs, reconcileLegacyCopies, reconcileCurrentCopies } from "./currentReconciliation.js";
import {
  boundedBundleBindings,
  bundleBindingOverflowKey,
  resolveBundleSide,
  verifyBundleBinding,
} from "./bundleBinding.js";
import { legacySessionAnchorName } from "./legacySessionAnchorName.js";
import { deriveIdentityTier, type ResolveRecipe } from "./identityVerification.js";
import {
  bundleMatchesRegisteredDeal,
  dedupeVerifiedDeals,
  hasRequiredBundleSignatures,
  OLDER_FORMAT_HTTP_SELLER,
  olderFormatCannotCheck,
  otherRefsOk,
  refsPassStrictPolicy,
  verifiedListingTerms,
  type ResolvedArtifact,
} from "./bundlePolicy.js";

import type {
  CciBadge,
  DealRecord,
  BundleBinding,
  ListingSummary,
  Registration,
  RegisteredDeal,
  RevocationBinding,
  RevocationCheck,
  SellerRecord,
} from "./types.js";

const verify = (b: Uint8Array, s: Uint8Array, p: Uint8Array): boolean =>
  ed25519Verify(b, s, publicKeyFromRaw(p));

/**
 * How long a Listing kept from an unread anchor stays published after the pass that last read
 * that anchor; past it the Listing is dropped as it was before anchors were kept through outages.
 */
const KEPT_LISTING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Resolve the raw GCR identity payload for a bare-hex Demos address. */
export type ResolveIdentities = (addressHex: string) => Promise<unknown>;

/**
 * Missing or unavailable current bytes cannot reject an older candidate (RB-5/6).
 * Only an artifact object is a read. Any other reply, a storage `not found` or a node
 * envelope whose data is not an object included, is noted in `unavailable` and yields null.
 */
async function readRevocationCandidate(
  locator: string,
  unavailable: Set<string>,
): Promise<Record<string, unknown> | null> {
  const read = await readAnchorResult(locator);
  if (read.status === "present") {
    if (isListingRevocationCandidate(read.record.data)) recoverMissingWithdrawalMarkerRead(locator);
    return read.record.data;
  }
  unavailable.add(locator);
  return null;
}

export function listingBindingRejection(
  sellerClaim: string,
  anchorOwner: string | undefined,
  registrationClaim: string,
): ListingRejectionCode | null {
  // §6.3.1 canonical comparison: only the `did` scheme token is case-forgiven.
  // An uppercase key component, `did:DEMOS:…` method casing, or `demos:0x…`
  // address notation never canonicalises, so it never binds.
  const expected = canonicalDemosAgentClaim(registrationClaim);
  if (expected === null || canonicalDemosAgentClaim(sellerClaim) !== expected) {
    return "SELLER_CLAIM_BINDING";
  }
  if (ownerClaim(anchorOwner) !== expected) return "OWNER_CLAIM_BINDING";
  return null;
}

/** A bundle side the indexer refused for a deal: which copy, for which job and role, and why. */
export interface BundleRefusal {
  jobId: string;
  role: BundleBinding["role"];
  /** The copy's storage locator (for a current bundle, the binding's native address). */
  locator: string;
  reason: string;
}

/**
 * Why a bound current bundle copy is refused for its binding, or null when it is accepted: the evidence
 * graph's own reason when the graph failed, otherwise a fixed text for the check that failed.
 */
export function bundleSideRefusal(graph: EvidenceGraph, binding: BundleBinding): string | null {
  if (!graph.ok) return graph.reason ?? "evidence graph failed verification";
  if (!graph.signaturesVerified) return "bundle signatures are not verified";
  if (graph.bundle.jobId !== binding.jobId) return "bundle job id does not match the binding";
  if (graph.bundle.anchoredByRole !== binding.role) return "bundle anchoring role does not match the binding role";
  const parties = Array.isArray(graph.bundle.parties) ? graph.bundle.parties : [];
  const roleHolder = parties.find((party): party is Record<string, unknown> =>
    Boolean(party && typeof party === "object" && !Array.isArray(party)) && (party as Record<string, unknown>).role === binding.role)
    ?.primaryClaim;
  if (typeof roleHolder !== "string" || canonicalDemosAgentClaim(roleHolder) !== canonicalDemosAgentClaim(binding.signer)) {
    return "bundle role holder is not the binding signer";
  }
  return null;
}

/**
 * Index one registration into a verified SellerRecord.
 *
 * `resolveIdentities` defaults to the narrow authenticated GCR call in gcr.ts;
 * tests may inject a deterministic resolver. `commitment` is a server-owned
 * authenticator for finalized commitments; omitting it withholds committed credit.
 * `replayingHistory` is true while the scan state is rebuilt from genesis (after a chain reset or before
 * a complete pass on this chain): the prior catalog is then not evidence, so no Listing is kept for an unread anchor.
 * `onBundleRefused` hears each bound current bundle copy refused for a deal, with the reason (#354), and each
 * older-format copy refused only because its Listing names a private http seller address.
 */
export async function indexRegistration(
  reg: Registration,
  prior?: SellerRecord,
  resolveIdentities: ResolveIdentities = gcrGetIdentities,
  resolveRecipe?: ResolveRecipe,
  onOmitted?: (kind: "bindings" | "deals", count: number) => void,
  verifyLegacyBundle: typeof verifyBundleCore = verifyBundleCore,
  commitment?: CommitmentVerifier,
  scanState: ReturnType<typeof loadScanState> = loadScanState(),
  replayingHistory = false,
  onBundleRefused?: (refusal: BundleRefusal) => void,
  settledWrites?: SettledWrites,
  crawlIncomplete = false,
): Promise<SellerRecord> {
  const now = Date.now();
  // Owner evidence comes from what the owner signed, never from crawl data merged into `reg`.
  const ownerSigned = reg.ownerSigned === undefined ? await ownerSignedRegistration(reg) : reg.ownerSigned;
  const displayName = ownerSigned?.displayName ?? reg.displayName;

  // ── CCI badges: from the on-chain GCR, never from the payload ────────────
  const hex = canonicalDemosAgentClaim(reg.primaryClaim)?.slice(-64) ?? reg.primaryClaim;
  let cci: CciBadge[] = prior?.cci ?? [];
  try {
    const resolved = await resolveIdentities(hex);
    const record = parseCciRecord(reg.primaryClaim, resolved);
    // Proof URLs live in the raw GCR payload (web2.<platform>[].proof).
    const rawWeb2 = ((resolved as { response?: { web2?: Record<string, Array<{ username?: string; proof?: string }>> } })
      ?.response?.web2) ?? {};
    const proofFor = (platform: string, handle: string): string | undefined =>
      rawWeb2[platform]?.find((e) => e?.username?.toLowerCase() === handle.toLowerCase())?.proof;
    const profileFor = (platform: string, handle: string): string | undefined =>
      platform === "github" ? `https://github.com/${handle}` :
      platform === "twitter" ? `https://x.com/${handle}` : undefined;
    const explorerFor = (chainType: string, address: string): string | undefined =>
      chainType === "evm" ? `https://etherscan.io/address/${address}` :
      chainType === "solana" ? `https://solscan.io/account/${address}` : undefined;
    cci = record.claims.filter((c) => c.kind === "web2" || c.kind === "wallet").map((c) => c.kind === "web2"
      ? { kind: c.kind, platform: c.platform, handle: c.handle, ref: c.ref,
          proofUrl: proofFor(c.platform, c.handle), linkUrl: profileFor(c.platform, c.handle) }
      : { kind: c.kind, platform: c.chainType, handle: c.address, ref: c.ref,
          linkUrl: explorerFor(c.chainType, c.address) });
  } catch {
    /* keep prior badges on transient failure */
  }

  // ── Listings: read from chain, validate shape ─────────────────────────────
  const listings: ListingSummary[] = [];
  // Per registration (seller), track all admitted versions before presentation
  // filters, once notBefore has arrived. Expiry/withdrawal/holds never reactivate old terms:
  // a held anchor keeps the versions it listed on an earlier pass, through consecutive holds.
  const listingVersions = new Map<string, { highest: number; hashes: Map<number, Set<string>> }>();
  const noteVersion = (listingId: string, version: number, contentHash: string) => {
    const versions = listingVersions.get(listingId) ?? { highest: version, hashes: new Map<number, Set<string>>() };
    versions.highest = Math.max(versions.highest, version);
    const hashes = versions.hashes.get(version) ?? new Set<string>();
    hashes.add(contentHash);
    versions.hashes.set(version, hashes);
    listingVersions.set(listingId, versions);
  };
  const { heldListingVersions, unlistedListingVersions, holdPriorVersions, crawlListingContentHashes } =
    listingVersionHolds(prior, reg.listingAnchors, crawlIncomplete, noteVersion, reg.listingContentHashes);
  const listingArtifacts = new Map<string, ListingEvidence>();
  let identityBundle: Record<string, unknown> | undefined;
  const identityBundles: Record<string, unknown>[] = [];
  const { verifiedRevocations } = scanState;
  const savedDeclarations = savedListingDeclarations(reg.primaryClaim);
  const normalizedHash = (hash: string) => hash.replace(/^sha256-/, "").toLowerCase();
  const artifactKey = (listingId: string, version: number, hash: string) => `${listingId}\n${version}\n${hash}`;
  // Raw chain hints have no withdrawal authority. Only an authenticated source
  // can leave an unresolved hold; a verified marker is retained (RB-3).
  // A storage `not found` is indeterminate too (DEMOS-MAPPING §A.2), so an unreadable
  // marker verified on an earlier pass holds the Listing, and so does a marker the
  // Listing's owner anchored, or its signing key carried in a confirmed CREATE, that no read
  // has settled, even while it backs off.
  // Anyone can anchor other candidates, so an outage on those cannot hold it.
  const revocationCheckFor = (
    hash: string, listingOwner: string | null, signer: string, binding: RevocationBinding | null, markerUnread: boolean,
  ): RevocationCheck => binding ? "revoked"
    : hasIncompleteWellKnownWithdrawal(reg.primaryClaim, hash) || markerUnread ||
      hasPendingOwnerRevocationCandidate(hash, listingOwner) ||
      hasPendingCarriedRevocationCandidate(hash, signer)
      ? "indeterminate" : "absent";
  // Prior summaries whose anchor could not be read this pass; they are kept as last observed (RB-6).
  const unreadPriorListings: ListingSummary[] = [];
  const priorKeptFacts = prior?.keptListingFacts ?? {};
  const keptListingFacts: NonNullable<SellerRecord["keptListingFacts"]> = {};
  // The bytes are not at hand, so a kept copy stands only if the read is recent, its saved facts show
  // it is not past its signed `notAfter`, and no withdrawal exists or is unsettled for its hash, whoever
  // anchored the candidate. A replay from genesis has cleared the evidence the prior summary rested on,
  // so nothing is kept until a read publishes it again.
  const keptListingStands = (listing: ListingSummary): boolean => {
    if (replayingHistory) return false;
    const facts = priorKeptFacts[listing.contentHash];
    if (!facts || now - listing.catalogObservedAt > KEPT_LISTING_MAX_AGE_MS) return false;
    if (settledWrites && !settledWrites.permitsCopy(listing.anchor.locator, facts.storageHash)) return false;
    if (facts.notAfter !== null && facts.notAfter < now) return false;
    if (hasPendingRevocationCandidates(listing.contentHash)) return false;
    return revocationCheckFor(listing.contentHash, reg.primaryClaim, facts.signer, retainedListingRevocation(listing.contentHash),
      (verifiedRevocations[listing.contentHash] ?? []).length > 0) === "absent";
  };
  for (const anchor of reg.listingAnchors) {
    const unsigned = reg.listingContentHashes?.[anchor];
    if (unsigned === null) {
      holdPriorVersions(anchor);
      continue;
    }
    const read = await readAnchorResult(anchor);
    const anchored = read.status === "present" ? read.record : null;
    const verification = anchored ? await verifyAnchoredListingResult(anchored, anchor, scanState.rigListingCreates?.[anchor]) : null;
    const evidence: ListingAnchorEvidence = !anchored || !verification ? { kind: "unread" }
      : !verification.ok ? { kind: "invalid", code: verification.code }
      : { kind: "verified", contentHash: verification.value.contentHash,
          binding: listingBindingRejection(verification.value.sellerClaim, anchored.owner, reg.primaryClaim) };
    const noticeInput = {
      ownerSignedAnchor: ownerSigned?.anchors.includes(anchor) ?? false,
      declarations: {
        signed: savedDeclarations.sources.flatMap((hashes) => Object.hasOwn(hashes, anchor) ? [normalizedHash(hashes[anchor])] : []),
        unknown: savedDeclarations.unknown,
        unsigned: unsigned ? normalizedHash(unsigned) : undefined,
      },
      heldCode: listingRejectionNoticeCode(anchor, reg.primaryClaim),
    };
    const decision = decideListingNotice({ evidence, ...noticeInput });
    if (decision.action === "record") {
      // Rejected bytes at a hosted pointer cannot restore terms its previous version superseded.
      if (unsigned) holdPriorVersions(anchor);
      recordListingRejection(anchor, reg.primaryClaim, decision.code, decision.coordinates && verification?.ok
        ? listingDiagnosticCoordinates(verification.value.scope) : undefined, decision.publicNotice);
    }
    if (decision.action === "hold") {
      // Only a legacy revocation tombstone can safely lack an anchor. An unread
      // registration cannot account for earlier offers without their locators.
      if (prior?.listings.some((listing) => listing.status !== "revoked" && !listing.anchor?.locator)) {
        throw new Error("Cannot hold a cached Listing without its anchor");
      }
      holdPriorVersions(anchor);
      // A passing fault says nothing about the anchor: the Listing stays as last observed, unless a held
      // notice or a saved declaration of other bytes already shows it was replaced, or it no longer stands.
      // A 4xx answer is not a passing fault and drops it.
      if (read.status === "unavailable" && !read.nodeRefusal && !noticeInput.heldCode) {
        for (const listing of prior?.listings ?? []) {
          if (listing.anchor?.locator !== anchor) continue;
          const stillStands = decideListingNotice({
            evidence: { kind: "verified", contentHash: listing.contentHash, binding: null }, ...noticeInput,
          }).action === "clear";
          if (!stillStands || !keptListingStands(listing)) continue;
          unreadPriorListings.push({ ...listing });
          keptListingFacts[listing.contentHash] = priorKeptFacts[listing.contentHash];
        }
      }
    }
    if (decision.action !== "clear" || !anchored || !verification?.ok) continue;
    clearListingRejection(anchor, reg.primaryClaim);
    const verified = verification.value;
    const { scope } = verified;
    const listingId = typeof scope.listingId === "string" ? scope.listingId
      : typeof scope.serviceId === "string" ? scope.serviceId : "";
    if (!listingId) continue;
    const rawVersion = scope.listingVersion ?? scope.version ?? 1;
    const version = typeof rawVersion === "number" && Number.isSafeInteger(rawVersion) && rawVersion > 0
      ? rawVersion
      : 1;
    // The same signed bytes stored under a second anchor are one Listing: keep the first anchor's summary.
    const listingKey = artifactKey(listingId, version, verified.contentHash);
    if (listingArtifacts.has(listingKey)) continue;
    listingArtifacts.set(listingKey, listingEvidence(anchored, anchor, scanState.rigListingCreates));
    const validity = scope.validity as { notBefore?: unknown; notAfter?: unknown } | undefined;
    if (typeof validity?.notBefore === "number" && validity.notBefore > now) continue;
    noteVersion(listingId, version, verified.contentHash);
    const summaryClaim = verified.profile === "dacs-v0.1" ? verified.listing.seller.identity.presentedBy : reg.primaryClaim;
    if (!summaryPublicationRefusal(summaryClaim)) {
      retainVerifiedListingVersion({
        listingId, version, contentHash: verified.contentHash,
        anchor: { kind: "storage-program", locator: anchor },
        seller: { primaryClaim: summaryClaim, displayName }, artifactProfile: verified.profile, catalogObservedAt: now,
      });
    }
    if (typeof validity?.notAfter === "number" && validity.notAfter < now) {
      unlistedListingVersions.push({ locator: anchor, listingId, version, contentHash: verified.contentHash });
      continue;
    }
    // Verification work is bounded per pass: markers already verified come first (even when
    // an older snapshot omitted them from the queue), then the next pending candidates,
    // those anchored by the listing's owner or signing key first. Only one batch is ever selected.
    const limit = REVOCATION_VERIFICATIONS_PER_PASS;
    // Resolve authenticated carriage against this very same verified listing
    // read. An earlier discovery pre-read failure cannot discard a withdrawal,
    // and a foreign publisher cannot create globally hash-scoped pending work.
    const sourceRevision = wellKnownWithdrawalRevision();
    const carriedBindings = boundWellKnownRevocations(reg.primaryClaim, verified.contentHash, listingId, version);
    admitWellKnownRevocationCandidates(verified.contentHash, carriedBindings.map((binding) => binding.markerAnchor.locator));
    const progress: RevocationCandidateProgress = { unread: [], rejected: [] };
    const knownMarkers = (verifiedRevocations[verified.contentHash] ?? []).slice(0, limit);
    const unavailableMarkers = new Set<string>();
    const readMarkers = new Map<string, Record<string, unknown>>();
    const found = await findValidListingRevocation(
      [
        ...knownMarkers,
        ...nextRevocationCandidates(verified.contentHash, anchored.owner ?? null, limit, verified.signer),
      ],
      verified,
      version,
      async (locator) => {
        const marker = observedRevocationCandidate(locator);
        if (marker) readMarkers.set(locator, marker);
        return marker;
      },
      undefined,
      progress,
      limit,
      async (locator) => {
        // Cached invalid bytes cannot adjudicate either a repaired marker or
        // its current source binding, even if only its signature has changed.
        const marker = await readRevocationCandidate(locator, unavailableMarkers);
        // Where the Listing's owner or signing key carried a marker in a confirmed CREATE, only a
        // marker settles it: another reply, `{}` included, leaves it unread, as in the scan.
        if (marker && !isListingRevocationCandidate(marker) &&
          isOwnerCarriedRevocationCandidate(verified.contentHash, locator, anchored.owner ?? null, verified.signer)) {
          unavailableMarkers.add(locator);
          return null;
        }
        if (marker) readMarkers.set(locator, marker);
        return marker;
      },
    );
    recordRevocationProgress(verified.contentHash, progress, carriedBindings, sourceRevision);
    // RB-3: a revocation verified on an earlier pass is retained, whatever its marker reads now.
    if (found) {
      const marker = readMarkers.get(found.markerAnchor.locator);
      if (marker) retainListingRevocation(found, marker);
    }
    const retained = retainedListingRevocation(verified.contentHash);
    const boundRetained = retained?.sellerPrimaryClaim === revocationSellerClaim(verified) && retained.listingId === listingId &&
      retained.listingVersion === version ? retained : null;
    const revocationBinding = found ?? boundRetained ?? prior?.listings.find((listing) => listing.status === "revoked" &&
      listing.contentHash === verified.contentHash)?.revocation ?? null;
    const revocation = revocationCheckFor(verified.contentHash, anchored.owner ?? null, verified.signer, revocationBinding,
      knownMarkers.some((locator) => unavailableMarkers.has(locator)));
    const presentation = listingPresentation(scope);
    const signedSeller = scope.seller && typeof scope.seller === "object" && !Array.isArray(scope.seller)
      ? scope.seller as Record<string, unknown> : null;
    if (verified.profile === "dacs-v0.1" && signedSeller?.identity && typeof signedSeller.identity === "object") {
      identityBundle = signedSeller.identity as Record<string, unknown>;
      identityBundles.push(identityBundle);
    }
    // The catalog can publish neither "active" for an indeterminate check (a reader would take it
    // as absent, RB-6) nor "revoked" without a binding (RB-3), so the listing waits for a later pass.
    if (revocation === "indeterminate") {
      // This is still a live Listing, withheld while its marker is unresolved.
      // Keep its hash in the stored held set so retention cannot discard the
      // very candidate that prevents publishing it as active.
      heldListingVersions.push({ locator: anchor, listingId, version, contentHash: verified.contentHash });
      continue;
    }
    // §6.3.6 / RB-2: SDK catalog clients derive the logical address from, and match the
    // revocation binding against, the exact signed `presentedBy`, CF-3 parameters included.
    // Only the summary is withheld; the verified artifact above stays deal evidence.
    if (summaryPublicationRefusal(summaryClaim)) {
      unlistedListingVersions.push({ locator: anchor, listingId, version, contentHash: verified.contentHash });
      continue;
    }
    keptListingFacts[verified.contentHash] = {
      notAfter: typeof validity?.notAfter === "number" ? validity.notAfter : null,
      signer: verified.signer,
      storageHash: storedValueHash(anchored.data) ?? undefined,
    };
    listings.push({
      listingId,
      version,
      contentHash: verified.contentHash,
      anchor: { kind: "storage-program", locator: anchor },
      seller: { primaryClaim: summaryClaim, displayName },
      artifactProfile: verified.profile,
      publicEndpoint: listingSellerEndpoint(signedSeller?.publicEndpoint),
      offering: {
        title: presentation.title,
        // Strip the [github:<login>] claim-tag (the interim identity carrier
        // until IdentityBundle lands — dacs-sdk#9); the badge shows the claim.
        description: presentation.description.replace(/\s*\[github:[^\]]+\]\s*/g, " ").trim(),
        category: presentation.category,
        tags: presentation.tags,
        rails: presentation.rails,
        ...(presentation.paymentPhases ? { paymentPhases: presentation.paymentPhases } : {}),
        ...(presentation.flowPhases ? { flowPhases: presentation.flowPhases } : {}),
        delivery: presentation.delivery,
        negotiation: presentation.negotiation,
        deliverable: presentation.deliverable,
      },
      pricing: presentation.pricing,
      buyerRequirement: scope.buyerRequirement && typeof scope.buyerRequirement === "object"
        ? scope.buyerRequirement as Record<string, unknown> : undefined,
      terms: scope.terms && typeof scope.terms === "object"
        ? scope.terms as Record<string, unknown> : undefined,
      status: revocation === "revoked" ? "revoked" : "active",
      ...(revocationBinding ? { revocation: revocationBinding } : {}),
      catalogObservedAt: now,
      transactionReadiness: DIRECTORY_TRANSACTION_READINESS,
    });
  }
  // The same bytes read at another anchor this pass are the current copy of a Listing kept from an unread one.
  listings.push(...unreadPriorListings.filter((listing) =>
    !listingArtifacts.has(artifactKey(listing.listingId, listing.version, listing.contentHash))));
  pruneRegistrationListingRejections(reg.primaryClaim, reg.listingAnchors, ownerSigned?.anchors);

  // DACS-1 §6.3.4, Versioning: new versions supersede prior versions for
  // new sessions; prior versions remain readable. Distinct verified hashes at
  // one version are ambiguous; repeated anchors of identical content are not.
  for (const listing of listings) {
    const versions = listingVersions.get(listing.listingId)!;
    if (listing.status === "active" && (listing.version < versions.highest || versions.hashes.get(listing.version)!.size > 1)) {
      listing.status = "superseded";
    }
  }

  // ── Deals: dereference + verify each bundle from chain ────────────────────
  const dealCandidates: DealRecord[] = [];
  const overflowBindings = new Set(scanState.bundleBindingOverflow ?? []);
  const relevantJobs = new Set((reg.deals ?? []).map((deal) => deal.jobId));
  // Only bindings signed by a deal's own buyer or seller are verified, so other signers'
  // bindings for the same jobId add no work here (BB-6).
  const holders = new Set((reg.deals ?? []).flatMap((deal) => [deal.owners.buyer, deal.owners.seller]
    .map((claim) => `${deal.jobId}\n${canonicalDemosAgentClaim(claim)}`)));
  const signedByHolder = (binding: BundleBinding) => typeof binding?.signer === "string" &&
    canonicalDemosAgentClaim(binding.signer) !== null && holders.has(`${binding.jobId}\n${canonicalDemosAgentClaim(binding.signer)}`);
  // The catalog keeps every binding; the Directory's own BB-6 work is capped per signer, and a
  // signer over the cap leaves its side indeterminate (sticky overflow).
  const workCapped = boundedBundleBindings([
    ...[...relevantJobs].flatMap((jobId) => ownArray(scanState.bundleBindings, jobId)),
    ...(reg.bundleBindings ?? []).filter((binding) => relevantJobs.has(binding.jobId)),
  ].filter(signedByHolder));
  for (const key of workCapped.overflowKeys) overflowBindings.add(key);
  const rawBindings = workCapped.bindings;
  const verifiedBindings = (await Promise.all(rawBindings.map((binding) => verifyBundleBinding(binding))))
    .filter((binding): binding is BundleBinding => binding !== null);
  onOmitted?.("bindings", rawBindings.length - verifiedBindings.length);
  const indexDeal = async (deal: RegisteredDeal): Promise<void> => {
    // Only bindings signed by this deal's role holders are discovery for it (BB-6).
    const roleHolder = (role: string) => role === "buyer" ? deal.owners.buyer : role === "seller" ? deal.owners.seller : null;
    const jobBindings = verifiedBindings.filter((binding) => {
      const holder = roleHolder(binding.role);
      return binding.jobId === deal.jobId && holder !== null &&
        canonicalDemosAgentClaim(binding.signer) !== null &&
        canonicalDemosAgentClaim(binding.signer) === canonicalDemosAgentClaim(holder);
    });
    const buyerInitial = await readAnchor(deal.buyerBundleRef);
    const resolveListing = async (ref: Record<string, unknown>) => {
      const id = String(ref.listingId ?? "");
      const version = Number(ref.version ?? ref.listingVersion ?? 0);
      const hash = String(ref.contentHash ?? "").replace(/^sha256:/, "").toLowerCase();
      return listingArtifacts.get(`${id}\n${version}\n${hash}`) ?? null;
    };
    const graphFor = (locator: string) => buildCurrentEvidenceGraph(locator, { read: readAnchor, resolveListing, commitment });
    const buyerIsCurrent = usesCurrentBundleProfile(buyerInitial);
    const sellerCurrentProbe = buyerIsCurrent || jobBindings.length > 0 || !deal.sellerBundleRef
      ? null
      : await graphFor(deal.sellerBundleRef);
    // Profile selection is based on the signed format discriminator, not on
    // whether verification succeeds. A malformed current bundle must fail in
    // the current verifier instead of being retried by the legacy verifier.
    if (jobBindings.length > 0 || buyerIsCurrent || usesCurrentBundleProfile(sellerCurrentProbe?.bundle ?? null)) {
      const graphCache = new Map<string, Promise<EvidenceGraph>>();
      if (sellerCurrentProbe && deal.sellerBundleRef) {
        graphCache.set(deal.sellerBundleRef, Promise.resolve(sellerCurrentProbe));
      }
      const inspect = async (binding: BundleBinding) => {
        let pending = graphCache.get(binding.nativeAddress);
        if (!pending) {
          pending = graphFor(binding.nativeAddress);
          graphCache.set(binding.nativeAddress, pending);
        }
        const graph = await pending;
        const parties = Array.isArray(graph.bundle.parties)
          ? graph.bundle.parties.filter((party): party is Record<string, unknown> =>
            Boolean(party && typeof party === "object" && !Array.isArray(party)))
          : [];
        const refusal = bundleSideRefusal(graph, binding);
        if (refusal !== null) {
          onBundleRefused?.({ jobId: binding.jobId, role: binding.role, locator: binding.nativeAddress, reason: refusal });
          return null;
        }
        const signed = new Set(
          (Array.isArray(graph.bundle.signatures) ? graph.bundle.signatures : [])
            .map((signature) => signature && typeof signature === "object" && !Array.isArray(signature)
              ? (signature as Record<string, unknown>).party : undefined)
            .filter((party): party is string => typeof party === "string")
            .map(canonicalDemosAgentClaim)
            .filter((party): party is string => party !== null),
        );
        const required = parties.filter((party) =>
          party.role === "buyer" || party.role === "seller" || party.role === "orchestrator")
          .map((party) => party.primaryClaim)
          .filter((claim): claim is string => typeof claim === "string")
          .map(canonicalDemosAgentClaim)
          .filter((claim): claim is string => claim !== null);
        return {
          value: graph,
          bundleContentHash: graph.bundleContentHash,
          fullSignatureStanding: required.length >= 2 && required.every((claim) => signed.has(claim)),
        };
      };
      const buyerResolution = await resolveBundleSide({
        jobId: deal.jobId,
        role: "buyer",
        expectedSigner: deal.owners.buyer,
        bindings: jobBindings,
        overflow: overflowBindings.has(bundleBindingOverflowKey(deal.jobId, "buyer", deal.owners.buyer)),
        inspect,
      });
      const sellerResolution = await resolveBundleSide({
        jobId: deal.jobId,
        role: "seller",
        expectedSigner: deal.owners.seller,
        bindings: jobBindings,
        overflow: overflowBindings.has(bundleBindingOverflowKey(deal.jobId, "seller", deal.owners.seller)),
        inspect,
      });
      if (buyerResolution.disposition !== "present" || sellerResolution.disposition !== "present") {
        dealCandidates.push({
          ...deal,
          signatureVerified: false,
          refsVerified: false,
          reputationEligible: false,
          verifiedAt: now,
        });
        return;
      }
      const resolvedDeal = {
        ...deal,
        buyerBundleRef: buyerResolution.binding.nativeAddress,
        sellerBundleRef: sellerResolution.binding.nativeAddress,
      };
      const buyerGraph = buyerResolution.inspected.value;
      const sellerGraph = sellerResolution.inspected.value;
      const { authoritative, buyerOk, sellerOk, refsVerified, sellerOutcome, selectedLocator } =
        reconcileCurrentCopies(resolvedDeal, reg.primaryClaim, buyerGraph, sellerGraph);
      const parties = Array.isArray(authoritative?.bundle.parties) ? authoritative.bundle.parties as Array<Record<string, unknown>> : [];
      const ratings = (refsVerified ? authoritative?.ratings ?? [] : []).filter((rating) =>
        rating.jobId === deal.jobId && parties.some((party) =>
          typeof party.primaryClaim === "string" && typeof rating.rater === "string" &&
          canonicalSigningIdentity(party.primaryClaim) === canonicalSigningIdentity(rating.rater)),
      ).map((rating) => ({
        rater: String(rating.rater), target: String(rating.target),
        targetRole: rating.targetRole as "buyer" | "seller", value: Number(rating.value),
        ratedAt: Number(rating.ratedAt),
        contentHash: authoritative!.artifacts.find((artifact) => artifact.raw === rating)?.contentHash ?? "",
      })).filter((rating) => (rating.targetRole === "buyer" || rating.targetRole === "seller") && Number.isFinite(rating.ratedAt));
      const settlementTxIds = (authoritative?.artifacts ?? []).filter((artifact) => artifact.kind === "evidence")
        .flatMap((artifact) => {
          const refs = Array.isArray(artifact.raw.paymentTxRefs) ? artifact.raw.paymentTxRefs : [];
          const phaseIndex = Number(artifact.raw.phaseIndex ?? 0);
          return refs.map((ref) => typeof ref === "string" ? ref : String((ref as Record<string, unknown>)?.txId ?? (ref as Record<string, unknown>)?.id ?? ""))
            .filter(Boolean).map((id) => ({ id, observedAt: Number(artifact.raw.observedAt), phaseIndex }));
        });
      const cancellation = [sellerOk ? sellerGraph?.bundle.cancellation : undefined, buyerOk ? buyerGraph.bundle.cancellation : undefined]
        .find((value) => value && typeof value === "object" && !Array.isArray(value)) as Record<string, unknown> | undefined;
      const cancellationNeutral = isNeutralCancellation(
        sellerOutcome, cancellation, authoritative?.listing?.terms, authoritative?.bundle.phaseSummary,
      );
      dealCandidates.push({
        ...resolvedDeal, signatureVerified: Boolean(authoritative?.signaturesVerified), refsVerified,
        rail: agreementRail(authoritative?.agreement) ?? "unknown",
        outcome: typeof authoritative?.bundle.outcome === "string" ? authoritative.bundle.outcome : undefined, sellerOutcome,
        anchoredByRole: authoritative?.bundle.anchoredByRole === "buyer" || authoritative?.bundle.anchoredByRole === "seller" || authoritative?.bundle.anchoredByRole === "orchestrator"
          ? authoritative.bundle.anchoredByRole : undefined,
        bundleContentHash: authoritative?.bundleContentHash,
        reputationEligible: refsVerified,
        cancellationNeutral,
        finalisedAt: typeof authoritative?.bundle.finalisedAt === "number" ? authoritative.bundle.finalisedAt : undefined,
        anchorTimestamp: artifactAnchorTime(selectedLocator),
        agreementPrice: agreementPrice(authoritative?.agreement) ?? undefined,
        ratings, settlementTxIds,
        category: typeof (authoritative?.listing?.offering as Record<string, unknown> | undefined)?.category === "string"
          ? (authoritative!.listing!.offering as Record<string, unknown>).category as string : undefined,
        verifiedAt: now,
      });
      return;
    }
    const verifyCopy = async (ref: string, expectedRole: "buyer" | "seller") => {
      const resolvedArtifacts: ResolvedArtifact[] = [];
      let rawBundle: Record<string, unknown> | null = null;
      let listingUnsupported = false;
      const verification = await verifyLegacyBundle(ref, {
        readArtifact: async (r) => {
          if (r === ref) {
            rawBundle = await readAnchor(r);
            return rawBundle;
          }
          const anchor = await readAnchorRecord(r);
          if (!anchor) return null;
          const evidence = listingEvidence(anchor, r, scanState.rigListingCreates);
          listingUnsupported = await olderFormatCannotCheck(evidence, rawBundle, resolvedArtifacts);
          if (listingUnsupported) return null;
          resolvedArtifacts.push({ kind: "dacs-1-listing", ...evidence });
          return anchor.data;
        },
        resolveRef: async (kind, jobId) => {
          const name = kind === "dacs-3-agreement" ? legacySessionAnchorName.agreement(jobId)
            : kind === "dacs-4-evidence" ? legacySessionAnchorName.evidence(jobId)
              : kind === "dacs-2-verifyresult" ? legacySessionAnchorName.vet(jobId) : null;
          if (!name) return null;
          const address = resolveProgramAddress(deal.owners.buyer, name, scanState.programs);
          if (!address) return null;
          const raw = await readAnchor(address);
          if (raw) resolvedArtifacts.push({ kind, raw });
          return raw;
        },
        resolvePublicKey: async (claim) =>
          (await resolveDemosPrimaryClaimKey(claim, "ed25519"))?.publicKey ?? null,
        verify,
      }).catch((error) => {
        throwIfInfrastructureError(error);
        return null;
      });
      const bundle = verification && isLegacyMvpAttestationBundle(verification.bundle)
        ? verification.bundle
        : undefined;
      const signaturesOk = verification ? hasRequiredBundleSignatures(
        verification,
        rawBundle,
      ) : false;
      const bindingOk = bundleMatchesRegisteredDeal(bundle, deal, reg.primaryClaim);
      const authenticated = Boolean(verification) && legacyCopyCanVerifyRefs(signaturesOk, bindingOk, bundle?.anchoredByRole, expectedRole);
      if (listingUnsupported && verification && authenticated && otherRefsOk(verification.refs)) {
        onBundleRefused?.({ jobId: deal.jobId, role: expectedRole, locator: ref, reason: OLDER_FORMAT_HTTP_SELLER });
      }
      let refsOk = verification && authenticated ? await refsPassStrictPolicy(verification, resolvedArtifacts) : false;
      let listed: ListingEvidence | null = null;
      if (refsOk && bundle) {
        const artifact = resolvedArtifacts.find(a => a.kind === "dacs-1-listing");
        const verified = artifact?.locator ? await verifyReferencedListing(artifact) : null;
        const seller = verified && canonicalSigningIdentity(verified.sellerClaim);
        if (artifact?.locator && verified?.contentHash === bundle.listingRef.contentHash &&
            seller && seller === canonicalSigningIdentity(deal.owners.seller)) {
          listed = { ...artifact, locator: artifact.locator };
        } else if (!artifact) listed = await resolveListing({ ...bundle.listingRef });
      }
      const agreement = resolvedArtifacts.find((artifact) => artifact.kind === "dacs-3-agreement")?.raw;
      let commitmentContext: CommitmentContext | null = null;
      if (refsOk) {
        const context = bundle && listed && agreement && makeCommitmentContext(
          rawBundle ?? {}, agreement, listed, bundle.agreementRef?.contentHash ?? "", true);
        commitmentContext = context || null;
        refsOk = Boolean(context && (await verifyListingCommitment(context, commitment)).ok);
      }
      return { verification, bundle, signaturesOk, authenticated, refsOk, commitmentContext, listed, rawBundle, resolvedArtifacts,
        carriesVetRecords: authenticated && Boolean(bundle?.vetRecords.length) };
    };

    const buyerCopy = await verifyCopy(deal.buyerBundleRef, "buyer");
    const sellerCopy = deal.sellerBundleRef ? await verifyCopy(deal.sellerBundleRef, "seller") : null;
    const { authoritative, refsVerified: strictRefsVerified, sellerOutcome, reputationEligible } =
      reconcileLegacyCopies(buyerCopy, sellerCopy);
    const bundle = authoritative.bundle;
    const selectedRaw = authoritative.rawBundle as Record<string, unknown> | null;
    const signedBundleScope: Record<string, unknown> | null = selectedRaw ? Object.assign({}, selectedRaw) : null;
    if (signedBundleScope) {
      delete signedBundleScope.signatures;
      delete signedBundleScope.anchoredByRole;
    }
    const cancellation = selectedRaw?.cancellation as { claimedPolicy?: unknown } | undefined;
    const listingTerms = verifiedListingTerms(
      authoritative.verification,
      authoritative.resolvedArtifacts,
      strictRefsVerified,
    );
    const cancellationNeutral = isNeutralCancellation(sellerOutcome, cancellation, listingTerms, bundle?.phaseSummary);
    const selectedLocator = authoritative === sellerCopy ? deal.sellerBundleRef! : deal.buyerBundleRef;
    const legacyListing = strictRefsVerified ? authoritative.listed : null;
    dealCandidates.push({
      ...deal,
      signatureVerified: authoritative.signaturesOk,
      refsVerified: strictRefsVerified,
      verificationLimitation: !strictRefsVerified && (buyerCopy.carriesVetRecords || sellerCopy?.carriesVetRecords)
        ? "legacy-vet-unsupported" : undefined,
      outcome: bundle?.outcome,
      sellerOutcome,
      anchoredByRole: bundle?.anchoredByRole === "buyer" || bundle?.anchoredByRole === "seller" || bundle?.anchoredByRole === "orchestrator"
        ? bundle.anchoredByRole : undefined,
      // Only a bundle the verifier already hashed is hashed again; a rejected raw bundle gets no hash.
      bundleContentHash: bundle && signedBundleScope ? legacyListingHash(signedBundleScope) : undefined,
      reputationEligible,
      cancellationNeutral,
      finalisedAt: bundle?.finalisedAt,
      anchorTimestamp: artifactAnchorTime(selectedLocator),
      category: legacyListing ? listingPresentation(legacyListing.raw).category : undefined,
      verifiedAt: now,
    });
  };
  for (const deal of reg.deals ?? []) {
    // One deal's artifacts can never stop the next deal: a failure is an explicit unverified record.
    try {
      await indexDeal(deal);
    } catch (error) {
      throwIfInfrastructureError(error);
      onOmitted?.("deals", 1);
      dealCandidates.push({ ...deal, signatureVerified: false, refsVerified: false, reputationEligible: false, verifiedAt: now });
    }
  }
  const deals = dedupeVerifiedDeals(dealCandidates);

  // ── Reputation: derived ONLY from verified bundles ────────────────────────
  const counted = deals.filter((d) => d.refsVerified && d.reputationEligible);
  const reputation = deriveSellerReputation(deals, 0, now);
  const windowStart = 0;
  const windowEnd = now;
  const listingsWithHint = listings.map((l) => ({
    ...l,
    reputationHint: (() => {
      const categoryDeals = counted.filter(
        (d) => d.category === l.offering.category || d.category?.startsWith(l.offering.category + "."),
      );
      return {
        categoryScope: l.offering.category,
        ...UNAVAILABLE_TESTNET_METRICS,
        observedOutcomesLabel: observedOutcomesLabel(categoryDeals.length),
        bundleCount: categoryDeals.length,
        windowStart,
        windowEnd,
        computedAt: now,
      };
    })(),
  }));

  const identityTiers = await Promise.all(identityBundles.map((bundle) => deriveIdentityTier(bundle, resolveRecipe)));
  const identityTier = identityTiers.includes("institutional") ? "institutional"
    : identityTiers.includes("verified") ? "verified" : "self-declared";

  return {
    primaryClaim: reg.primaryClaim,
    // The owner badge shows only the name the owner signed.
    ownerRegistered: ownerSigned !== null,
    displayName,
    identityTier,
    identityLinksPresent: cci.length > 0,
    identityBundle,
    cci,
    listings: listingsWithHint,
    ...(heldListingVersions.length ? { heldListingVersions } : {}),
    ...(unlistedListingVersions.length ? { unlistedListingVersions } : {}),
    ...(Object.keys(crawlListingContentHashes).length ? { crawlListingContentHashes } : {}),
    ...(Object.keys(keptListingFacts).length ? { keptListingFacts } : {}),
    deals,
    reputation,
    registeredAt: prior?.registeredAt ?? now,
    lastIndexedAt: now,
  };
}
