/**
 * Catalog data model — the §6.3.6 shapes plus the registration input.
 * Everything the catalog *asserts* is either read from chain and re-verifiable,
 * or explicitly labelled a hint (§6.3.6: consumers MUST NOT treat hints as
 * authoritative without deriving from the underlying bundles themselves).
 */

/** What an agent (or its operator) submits to appear in the catalog. */
export interface Registration {
  /** The agent's primary claim (self-describing DID / Demos pubkey hex). */
  primaryClaim: string;
  displayName: string;
  /** Storage addresses of the agent's anchored listings. */
  listingAnchors: string[];
  /** From the hash-verified well-known crawler. Null holds prior versions without authorizing a read. */
  listingContentHashes?: Record<string, string | null>;
  /**
   * Deals offered as reputation evidence: bundle refs + the anchor owners
   * (needed to resolve owner-scoped referenced-artifact addresses on the real
   * substrate). Self-reported; the catalog verifies each cryptographically
   * before counting it, and the UI re-verifies in the visitor's browser.
   */
  deals?: RegisteredDeal[];
  /**
   * Signed DACS-5 logical-to-native bundle mappings carried by this catalog
   * registration. The carrier is not trusted: every record is independently
   * verified under BB-4 before it can be persisted, served, or used.
   */
  bundleBindings?: BundleBinding[];
  /**
   * Optional owner signature: ed25519 over the canonical registration message
   * (see register route) by the primaryClaim's key, produced by the Demos
   * wallet extension. Verified server-side; grants the "owner-registered"
   * badge. Unsigned submissions remain allowed (third-party, still
   * chain-verified).
   */
  ownerSignature?: { message: string; signature: string; signedAt: number };
  /**
   * What the owner signed, verified on the stored registration before crawl data is merged in; null when its
   * signature does not verify. In memory only, never stored; when absent, indexing verifies the registration given.
   */
  ownerSigned?: OwnerSignedRegistration | null;
}

/** The listing anchors and display name of a registration as its owner signed them. */
export interface OwnerSignedRegistration {
  anchors: string[];
  displayName: string;
}

/** DACS-5 §10.4.2 signed logical-to-native mapping for one anchored copy. */
export interface BundleBinding {
  bindingVersion: "1";
  jobId: string;
  role: "buyer" | "seller" | "orchestrator";
  logicalAddress: string;
  nativeAddress: string;
  bundleContentHash: string;
  anchorTx?: string;
  signer: string;
  signature: {
    algorithm: "ed25519";
    signer: string;
    value: string;
  };
  /** Preserve signed additive fields even when this reader does not interpret them. */
  [key: string]: unknown;
}

export interface RegisteredDeal {
  jobId: string;
  rail: string;
  buyerBundleRef: string;
  sellerBundleRef?: string;
  owners: { buyer: string; seller: string };
}

export type ArtifactProfile = "dacs-v0.1" | "legacy-sdk-v0.1" | "fixture-listing";

/** DACS-1 RB-2/RB-3 logical-to-native discovery record for a revocation marker. */
export interface RevocationBinding {
  sellerPrimaryClaim: string;
  listingId: string;
  listingVersion: number;
  listingContentHash: string;
  logicalAddress: string;
  markerAnchor: { kind: string; locator: string };
  markerContentHash: string;
}

export type RevocationCheck = "absent" | "revoked" | "indeterminate";

/** §6.3.6 ListingSummary (subset the MVP populates; shape per spec). */
export interface ListingSummary {
  listingId: string;
  version: number;
  contentHash: string;
  anchor: { kind: string; locator: string };
  seller: { primaryClaim: string; displayName: string };
  /** Which signed artifact contract was verified at the anchor. */
  artifactProfile?: ArtifactProfile;
  /** Optional seller endpoint from a current-spec listing. */
  publicEndpoint?: string;
  offering: {
    title: string;
    description?: string;
    category: string;
    tags: string[];
    /** §9.5 payment rails the listing accepts (from supportedPaymentRails). */
    rails?: string[];
    /** Current-spec payment phases from the signed pipeline, with the rail each pays. Absent on legacy SDK listings. */
    paymentPhases?: Array<{ kind: string; rail: string }>;
    /** Current-spec negotiation and commit phase kinds from the signed pipeline, in order. Absent on legacy SDK listings. */
    flowPhases?: string[];
    /** §9.6 delivery methods the listing offers (from supportedDelivery). */
    delivery?: string[];
    /** Negotiation modes the seller supports (from supportedNegotiation). */
    negotiation?: string[];
    /** Current-spec structured deliverable. Absent on legacy SDK listings. */
    deliverable?: Record<string, unknown>;
  };
  pricing: {
    kind?: "fixed" | "negotiable" | "auction" | "metered";
    priceHint?: string;
    currency?: string;
    unit?: string;
    minTotalHint?: string;
    minPct?: number;
    maxPct?: number;
    selectionRule?: string;
  };
  buyerRequirement?: Record<string, unknown>;
  terms?: Record<string, unknown>;
  /** superseded is a Directory presentation status, not a signed Listing field. */
  status: "active" | "revoked" | "superseded";
  /** Required for revoked records; forbidden on active records (DACS-1 RB-3). */
  revocation?: RevocationBinding;
  catalogObservedAt: number;
  /** Optional catalog observation; never a listing validity or trust signal. */
  reachabilityHint?: ReachabilityHint;
  /**
   * Catalog admission is not buyer/session admission. A buyer must dereference
   * the signed artifact and run the current SDK reader with its own policy and
   * runtime dependencies before transacting.
   */
  transactionReadiness?: DirectoryTransactionReadiness;
  reputationHint?: ReputationHint;
  /** Directory extension: machine-readable pointer to a verifier profile envelope. */
  inspection?: DirectoryInspectionAffordance;
}

export interface DirectoryTransactionReadiness {
  disposition: "unassessed";
  reason: string;
}

/** Internal verified native pointer for history; never an offer or public summary. */
export type ArchivedListingVersion = Pick<ListingSummary,
  "listingId" | "version" | "contentHash" | "anchor" | "seller" | "catalogObservedAt" | "artifactProfile">;

export interface ReachabilityHint {
  status: "reachable" | "unreachable" | "unknown";
  checkedAt: number;
  surface?: string;
}

export type DirectoryServiceMaturity =
  | "listed"
  | "sample-backed"
  | "callable"
  | "strict-bundle-history"
  | "live-paid";

export interface DirectoryInspectionAffordance {
  artifactType: "directory-service-profile";
  maturity: DirectoryServiceMaturity;
  href: string;
}

/** §6.3.6 ReputationHint — advisory; derived, never authoritative. */
export interface ReputationHint {
  categoryScope: string;
  metricsUnavailableReason?: string;
  observedOutcomesLabel?: string;
  metricsProfile?: "TP-1";
  completionRate: number | null;
  averageSellerRating?: number | null;
  bundleCount: number;
  windowStart: number;
  windowEnd: number;
  computedAt: number;
}

export interface VerifiedRating {
  rater: string;
  target: string;
  targetRole: "buyer" | "seller";
  /** Null in public testnet projections; inspect the individual source evidence. */
  value: number | null;
  metricsUnavailableReason?: string;
  ratedAt: number;
  contentHash: string;
}

/**
 * §6.3.2.1 identity tier — derived, never self-reported (IT-1..IT-3).
 * Only fresh resolved DACS-2 `verifiedBy` results may elevate this value.
 * GCR/CCI links are presented separately and never elevate the tier alone.
 */
export type IdentityTier = "institutional" | "verified" | "self-declared";

/** A CCI badge — a Web2/wallet claim read from the on-chain GCR. */
export interface CciBadge {
  kind: "web2" | "wallet";
  platform: string;
  handle: string;
  ref: string;
  /** The on-chain ownership proof (e.g. the GitHub gist) — the receipts. */
  proofUrl?: string;
  /** Where the claim lives (profile page / block explorer). */
  linkUrl?: string;
}

/** Verification snapshot for one registered deal. */
export interface DealRecord extends RegisteredDeal {
  /** Bundle signature layer: did every signature verify against its party's key? */
  signatureVerified: boolean;
  /** Referenced-artifact integrity (agreement/evidence/vet hash-checks). */
  refsVerified: boolean;
  /**
   * A disclosed reader limitation; never a substitute for a verification verdict.
   * "legacy-vet-unsupported": the deal is not verified and an authenticated, deal-bound copy of its
   * bundle carries vet records, which this reader cannot verify; the deal's other references may also
   * have failed, and the other copy may be missing or invalid.
   */
  verificationLimitation?: "legacy-vet-unsupported";
  outcome?: string;
  finalisedAt?: number;
  verifiedAt: number;
  category?: string;
  /** Outcome interpreted from this catalog seller's perspective. */
  sellerOutcome?: string;
  anchoredByRole?: "buyer" | "seller" | "orchestrator";
  bundleContentHash?: string;
  /** True only when the outcome belongs to the current DACS-5 closed set. */
  reputationEligible?: boolean;
  /** Established ST-10 policy cancellation; neutral in fault denominators. */
  cancellationNeutral?: boolean;
  /** Consensus-observed SR-2 write time, preferred to producer wall-clock. */
  anchorTimestamp?: number;
  /** Verified agreement price; only completed sessions contribute to volume. */
  agreementPrice?: { amount: string; currency: string };
  /** Signature/hash/session-bound DACS-5 ratings. */
  ratings?: VerifiedRating[];
  /** Settlement ids used for the SB-2 cross-job uniqueness gate. */
  settlementTxIds?: Array<{ id: string; observedAt: number; phaseIndex: number }>;
}

export interface SellerRecord {
  primaryClaim: string;
  /** True when the agent was found by the chain scanner, not registered. */
  discovered?: boolean;
  /** True when the registration was signed by the primaryClaim's own key. */
  ownerRegistered?: boolean;
  /** Domain(s) whose §6.3.5 well-known surface declared this agent. */
  wellKnownDomains?: string[];
  displayName: string;
  /** §6.3.2.1 derived tier (see IdentityTier note above). */
  identityTier?: IdentityTier;
  /** True when GCR exposes identity links; this is not DACS-2 verification. */
  identityLinksPresent?: boolean;
  /** Last verified current-spec IdentityBundle embedded by this seller. */
  identityBundle?: Record<string, unknown>;
  cci: CciBadge[];
  listings: ListingSummary[];
  /** Versions a held anchor carried from an earlier pass into supersession (DACS-1 §6.3.4). Never served. */
  heldListingVersions?: Array<{ locator: string; listingId: string; version: number; contentHash: string }>;
  /** Verified versions omitted by presentation filters. Supersession evidence only, never advertised. */
  unlistedListingVersions?: SellerRecord["heldListingVersions"];
  /** Last hosted declarations by anchor, independent of the bytes last read. Never served. */
  crawlListingContentHashes?: Registration["listingContentHashes"];
  /**
   * By Listing content hash, what a kept copy needs when its anchor cannot be read: the signed
   * `validity.notAfter` (null when none was signed), signing key and whole stored value hash including
   * the signature (absent on older rows). Never served.
   */
  keptListingFacts?: Record<string, { notAfter: number | null; signer: string; storageHash?: string }>;
  deals: DealRecord[];
  reputation: {
    metricsUnavailableReason?: string;
    observedOutcomesLabel?: string;
    metricsProfile?: "TP-1";
    completedLabel?: string;
    totalAgreementsLabel?: string;
    observedTransactionalVolumeLabel?: string;
    transactionCountByCurrencyLabel?: string;
    completed: number;
    bundleCount?: number;
    totalAgreements: number;
    completionRate: number | null;
    counterpartyAdjustedCompletionRate?: number | null;
    counterpartyFaultRate?: number | null;
    averageBuyerRating?: number | null;
    averageSellerRating?: number | null;
    observedTransactionalVolume?: Array<{ amount: string; currency: string }>;
    transactionCountByCurrency?: Array<{ currency: string; count: number }>;
    bundleRefs?: Array<{ kind: "dacs-5-bundle"; id: string; contentHash: string; anchor: { kind: "storage-program"; locator: string } }>;
    windowStart?: number;
    windowEnd?: number;
    windowingBasis?: "finalisedAt" | "sr2-anchor-timestamp";
  };
  registeredAt: number;
  lastIndexedAt: number;
}

export interface ScanProgress {
  cursor: number | null;
  tip: number | null;
  lag: number | null;
  cursorAdvancedAt: number | null;
  lastSuccessfulFullScanAt: number | null;
  /** Start of this successful incremental/full history walk; zero means genesis. */
  fromTx: number | null;
}

export interface Catalog {
  scanProgress?: ScanProgress;
  catalogVersion: "1";
  generatedAt: number;
  sellers: SellerRecord[];
}

/** Durable evidence provenance; readiness is granted only by a complete publication. */
export interface CatalogChain { evidenceChain: string; readySchema: number | null }

/** The block a saved scan position rests on: its number and hash, and the hash of the same chain's block 1. */
export interface SavedBlock { number: number; hash: string; firstHash: string }

/** A rig Listing CREATE to look up in its block. */
export interface RigCreateCheck {
  /** Two or more reads have omitted this CREATE. Retry in rotation. */
  retry?: true;
  txId: number;
  locator: string;
  blockNumber: number;
  transactionHash: string;
  proof: string;
}

/**
 * Every rig Listing CREATE up to `throughTxId` had its block read. `creates` holds the fingerprints found.
 * `owed` keeps omitted CREATEs until inclusion, with repeated misses in a rotating queue.
 */
export interface RigCreateChecks { throughTxId: number; creates?: Record<string, string>; owed?: RigCreateCheck[] }

/** Persisted scanner memory: cursor + accumulated discoveries. */
export interface ScanState {
  /** Retired persisted label, consumed by catalog-chain migration and omitted from canonical saves. */
  chainIdentity?: string;
  /** Retired provenance label for migration only. */
  withheldChainIdentity?: string;
  /** Historic values remain readable so migrations can trigger a full replay. */
  schemaVersion?: number;
  /** Saved by a network reset and dropped by the next complete run; the public list is hidden between the two. */
  rebuilding?: boolean;
  /** The admission upgrade withheld the previous reader's summaries pending a complete pass. */
  awaitingAdmissionReplay?: boolean;
  /** Saved when a run adopts a list that has no recorded chain, and dropped by the next complete run. */
  listChainUnknown?: boolean;
  lastSeenTxId: number;
  /** The block `lastSeenTxId` rests on, always saved with it. Every run reads that block again first. */
  chainBlock?: SavedBlock;
  /** Tip observed by the last published scan, or since by a run that failed on `chainBlock`; null means none and never corroborates a reset. */
  lastChainTip?: number | null;
  /** Newest transaction id and the local time (ms) the indexer first saw it as the newest. */
  tipObservation?: { id: number; since: number };
  /** Wall-clock time when lastSeenTxId most recently changed. */
  cursorAdvancedAt?: number;
  /** Descending transaction cursor for the bounded SR-2 consensus-time backfill. */
  anchorBackfillCursor?: number;
  /** Hash of the unresolved bundle locator/content-hash set for this backfill cycle. */
  anchorBackfillTargetKey?: string;
  /** True when the current unresolved target set has been searched to genesis. */
  anchorBackfillComplete?: boolean;
  /** Round-robin cursor for bounded engagement-surface probes. */
  reachabilityCursor?: number;
  /** owner + programName → observed native address (nonce-safe binding). */
  programs?: Record<string, string | null>;
  /** Legacy: listing content hash → revocation candidates. Moved into SQLite on load or save. */
  revocations?: Record<string, string[] | string>;
  /** RB-4-verified marker locators that candidate pruning must preserve. */
  verifiedRevocations?: Record<string, string[]>;
  /** jobId → BB-4-verified BundleBindings known to the catalog. */
  bundleBindings?: Record<string, BundleBinding[]>;
  /** jobId + role keys whose total discovery cap was exhausted (BB-7 indeterminate). */
  bundleBindingOverflow?: string[];
  /** listing anchor address → owner address */
  listings: Record<string, string>;
  /** Settled rig Listing CREATE fingerprints by native locator. */
  rigListingCreates?: Record<string, string>;
  /** This rig scan retained CREATEs even after their second omission. */
  rigCreateRetries?: true;
  /** Rig Listing CREATEs up to `lastSeenTxId` still waiting for proof. */
  rigCreatesOwed?: RigCreateCheck[];
  /**
   * CREATE checks saved by a run that stopped before the tip, with the block they rest on. A replay goes on
   * from them. The catalog is never built from their `creates`; a complete run replaces them.
   */
  rigCreateProgress?: RigCreateChecks & { block: SavedBlock };
  /** buyer owner + jobId (discoveredDealKey) → discovered deal */
  deals: Record<string, RegisteredDeal>;
}
