import { currentLifecycle, exactListingTuple, makeCommitmentContext, type CommitmentContext } from "./commitmentContext.js";
import { verifyListingCommitment, type CommitmentVerifier, type ListingEvidence } from "./commitmentFinality.js";
import { contentHash } from "@kynesyslabs/dacs/canonical";
import { canonicalize, sha256Hex } from "./canonical.js";
import { bundleSignerPolicy } from "./bundleSignerPolicy.js";
import { verifyReferencedListing } from "./listingVerification.js";
import {
  canonicalSigningIdentity,
  resolveDemosPrimaryClaimKey,
  verifyPrimaryClaimSignature,
  type ResolvePrimaryClaimKey,
} from "./primaryClaimKey.js";

export type ArtifactKind = "agreement" | "evidence" | "verify-result" | "composite" | "rating" | "listing" | "bundle" | "attestation";
export interface CurrentRef { anchor: { kind: string; locator: string }; contentHash: string; [key: string]: unknown }
export interface ResolvedEvidence { kind: ArtifactKind; ref?: CurrentRef; locator: string; raw: Record<string, unknown>; contentHash: string }
export interface EvidenceGraph {
  profile: "dacs-v0.1";
  /** Structural authentication only; credit additionally requires refsVerified and matching copies. */
  ok: boolean;
  reason?: string;
  bundle: Record<string, unknown>;
  bundleContentHash: string;
  signaturesVerified: boolean;
  refsVerified: boolean;
  credit?: { kind: "pre-commit" } | { kind: "committed"; context: CommitmentContext };
  errorCause?: unknown;
  artifacts: ResolvedEvidence[];
  agreement?: Record<string, unknown>;
  listing?: Record<string, unknown>;
  ratings: Record<string, unknown>[];
}
export interface EvidenceGraphDeps {
  read: (locator: string) => Promise<Record<string, unknown> | null>;
  /** The Listing, `{ refusal }` with the reason it can't be supplied, or null when there is no reason to give. */
  resolveListing: (ref: Record<string, unknown>) => Promise<ListingEvidence | { refusal: string } | null>;
  commitment?: CommitmentVerifier;
  resolvePrimaryClaimKey?: ResolvePrimaryClaimKey;
}

const rec = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const arr = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(rec).filter(Boolean) as Record<string, unknown>[] : [];
const sameSigningIdentity = (left: unknown, right: unknown): boolean =>
  typeof left === "string" && typeof right === "string" &&
  canonicalSigningIdentity(left) === canonicalSigningIdentity(right);
const OUTCOMES = new Set(["completed", "failed-perm", "failed-counterparty", "failed-substrate", "aborted-by-self", "aborted-by-other"]);
const PHASE_OUTCOMES = new Set(["ok", "fail"]);
const ERROR_CLASSES = new Set(["permanent", "transient", "counterparty", "substrate", "settlement-atomicity"]);
const MAX_GRAPH_ARTIFACTS = 64;
const withinArtifactLimit = (raw: Record<string, unknown>): boolean => Buffer.byteLength(JSON.stringify(raw), "utf8") <= 65_536;
const DECISIONS = new Set(["pass", "fail", "indeterminate", "error"]);
const BUNDLE_ROLES = new Set(["buyer", "seller", "orchestrator"]);
/** True only for a string that is a member of `allowed`; arrays and other values that convert to a member are refused. */
const inSet = (value: unknown, allowed: ReadonlySet<string>): boolean => typeof value === "string" && allowed.has(value);
const priceTermOk = (value: unknown): boolean => {
  const price = rec(value); const amount = price?.amount;
  return Boolean(price && typeof amount === "string" && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(amount) && /[1-9]/.test(amount) &&
    typeof price.currency === "string" && price.currency.length > 0 && price.currency.length <= 64);
};
const SEPARATORS: Record<Exclude<ArtifactKind, "attestation">, string> = {
  agreement: "dacs-agreement:v1:", evidence: "dacs-evidence:v1:", "verify-result": "dacs-verifyresult:v1:",
  composite: "dacs-composite:v1:", rating: "dacs-rating:v1:", listing: "dacs-listing:v1:", bundle: "dacs-bundle:v1:",
};
const PAYEE_BOUND_AGREEMENT_SEPARATOR = "dacs-payee-bound-agreement:v1:";
const FAULT_BUNDLE_SEPARATOR = "dacs-fault-bundle:v1:";

type AgreementProfile = "legacy" | "payee-bound";
const AGREEMENT_PATTERNS = new Set(["fixed-price", "rfq", "sealed-envelope"]);

/** Select the agreement type before interpreting fields; never strip-and-retry. */
function agreementProfile(raw: Record<string, unknown>): AgreementProfile | null {
  const hasLegacy = Object.prototype.hasOwnProperty.call(raw, "agreementVersion");
  const hasPayeeBound = Object.prototype.hasOwnProperty.call(raw, "payeeBoundAgreementVersion");
  if (hasLegacy === hasPayeeBound) return null;
  if (hasLegacy) return raw.agreementVersion === "1" ? "legacy" : null;
  return raw.payeeBoundAgreementVersion === "1" ? "payee-bound" : null;
}

function separatorFor(raw: Record<string, unknown>, kind: Exclude<ArtifactKind, "attestation">): string | null {
  if (kind !== "agreement") return SEPARATORS[kind];
  const profile = agreementProfile(raw);
  return profile === "legacy" ? SEPARATORS.agreement
    : profile === "payee-bound" ? PAYEE_BOUND_AGREEMENT_SEPARATOR : null;
}

function payoutBindingShapeOk(value: unknown): boolean {
  const binding = rec(value);
  return Boolean(binding && typeof binding.railId === "string" && binding.railId.length > 0 &&
    Number.isSafeInteger(binding.phaseIndex) && Number(binding.phaseIndex) >= 0 &&
    typeof binding.payeeAddress === "string" && binding.payeeAddress.length > 0);
}

const unixMsOk = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0;
const nonNegativeNumberOk = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value >= 0;
const optional = (value: unknown, valid: (present: unknown) => boolean): boolean => value === undefined || valid(value);
const ATTESTATION_ANCHOR_KINDS = new Set(["storage-program", "ipfs", "https"]);

/** True only for a bare lowercase 64-digit hex string, the one spelling the pinned SDK accepts for a content hash. */
export const wireSha256Ok = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** An agreement party's bundle hash is a wire sha256 or the same hash behind a lowercase `sha256:` prefix. A DACS-5 bundle party takes only the bare form. */
const agreementPartyHashOk = (value: unknown): boolean =>
  wireSha256Ok(value) || (typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value));

/** DACS-2 AttestationRef: an anchor, a sha256 content hash in wire spelling and an optional signer. */
function attestationRefShapeOk(value: unknown): boolean {
  const attestation = rec(value); const anchor = rec(attestation?.anchor);
  return Boolean(attestation && anchor && typeof anchor.kind === "string" && ATTESTATION_ANCHOR_KINDS.has(anchor.kind) &&
    typeof anchor.locator === "string" && anchor.locator.length > 0 &&
    wireSha256Ok(attestation.contentHash) && optional(attestation.signer, (signer) => typeof signer === "string"));
}

/**
 * DACS-3 §8.5 AgreementParty: the post-Vet bundle hash and the Vet record reference are required. The bundle hash
 * is bare lowercase hex or lowercase `sha256:` + hex, as the pinned SDK validator accepts.
 */
function agreementPartyShapeOk(value: unknown): boolean {
  const party = rec(value);
  return Boolean(party && agreementPartyHashOk(party.bundleHash) && attestationRefShapeOk(party.vetRecordRef));
}

const AGREEMENT_PARTY_ROLES = new Set(["buyer", "seller", "bidder-non-winning"]);

/**
 * DACS-3 §8.5 party roster, as the pinned SDK validator accepts it: every role is a known agreement role, there is
 * exactly one buyer and one seller and they are different identities. Losing bidders may be any number, including none.
 * Losing bidders are not required signers; `signatureOk` only requires the buyer and the seller.
 */
function agreementPartyRolesOk(parties: unknown[]): boolean {
  if (!parties.every((party) => inSet(rec(party)?.role, AGREEMENT_PARTY_ROLES))) return false;
  const buyers = arr(parties).filter((party) => party.role === "buyer");
  const sellers = arr(parties).filter((party) => party.role === "seller");
  return buyers.length === 1 && sellers.length === 1 && !sameSigningIdentity(buyers[0].primaryClaim, sellers[0].primaryClaim);
}

const DELIVERABLE_REF_KEYS = new Set(["deliverableType", "hash", "schemaUrl"]);
const DELIVERABLE_KINDS = new Set(["storage-program", "entitlement", "attested-payload", "external"]);

/**
 * DACS-4 §9.3 DeliverableRef, exactly as the pinned SDK validator accepts it: only `deliverableType`, `hash` and
 * `schemaUrl`, one of the four deliverable kinds, the sha256 hex of the anchored DeliverableSpec and an optional schema URL.
 */
function deliverableRefShapeOk(value: unknown): boolean {
  const deliverable = rec(value);
  return Boolean(deliverable && Object.keys(deliverable).every((key) => DELIVERABLE_REF_KEYS.has(key)) &&
    typeof deliverable.deliverableType === "string" && DELIVERABLE_KINDS.has(deliverable.deliverableType) &&
    wireSha256Ok(deliverable.hash) && optional(deliverable.schemaUrl, (schemaUrl) => typeof schemaUrl === "string"));
}

const FEE_PRICE_BASES = new Set(["inclusive", "exclusive"]);
const FEE_ITEM_KINDS = new Set(["network", "platform", "processing", "spread", "subscription", "other"]);
const FEE_RECURRENCE_PERIODS = new Set(["daily", "weekly", "monthly", "quarterly", "annual"]);

/** DACS-3 §8.5.3: a recurrence is bounded by at most one of `count` and `until`. */
function feeRecurrenceShapeOk(value: unknown): boolean {
  const recurrence = rec(value); const period = rec(recurrence?.period);
  return Boolean(recurrence && ((typeof recurrence.period === "string" && FEE_RECURRENCE_PERIODS.has(recurrence.period)) ||
      (period && Number.isSafeInteger(period.everySeconds) && Number(period.everySeconds) > 0)) &&
    optional(recurrence.count, (count) => Number.isSafeInteger(count) && Number(count) > 0) &&
    optional(recurrence.until, unixMsOk) &&
    !(recurrence.count !== undefined && recurrence.until !== undefined));
}

/** Fee amounts are wire strings: `priceTermOk` requires the amount to be a string, so an array or number is refused. */
const feeAmountOk = (value: unknown): boolean => typeof rec(value)?.amount === "string" && priceTermOk(value);

/** DACS-3 §8.5.3 FS-2: a FeeItem carries exactly one of `fixed` and `rateBps`. */
function feeItemShapeOk(value: unknown): boolean {
  const item = rec(value);
  return Boolean(item && typeof item.kind === "string" && FEE_ITEM_KINDS.has(item.kind) &&
    typeof item.collector === "string" && item.collector.length > 0 &&
    optional(item.label, (label) => typeof label === "string") &&
    (item.fixed === undefined) !== (item.rateBps === undefined) &&
    optional(item.fixed, feeAmountOk) && optional(item.rateBps, nonNegativeNumberOk) &&
    optional(item.toleranceBps, nonNegativeNumberOk) && optional(item.recurrence, feeRecurrenceShapeOk));
}

/**
 * DACS-3 §8.5.3 FS-1/FS-2: shape of the optional fee disclosure. Disclosure only (FS-3): this checks the
 * signed shape and never reconciles totals against items, price or settlement. The one cross-field rule is
 * presence only: `recurringTotal` is present exactly when some item carries a `recurrence`.
 */
function feeScheduleShapeOk(value: unknown, price: unknown): boolean {
  const schedule = rec(value); const oneOffTotal = rec(schedule?.oneOffTotal);
  return Boolean(schedule && typeof schedule.priceBasis === "string" && FEE_PRICE_BASES.has(schedule.priceBasis) &&
    Array.isArray(schedule.items) && schedule.items.every(feeItemShapeOk) &&
    schedule.items.some((item) => rec(item)?.recurrence !== undefined) === (schedule.recurringTotal !== undefined) &&
    feeAmountOk(oneOffTotal) && oneOffTotal?.currency === rec(price)?.currency &&
    optional(schedule.recurringTotal, feeAmountOk) && optional(schedule.minimumTermSeconds, nonNegativeNumberOk) &&
    optional(schedule.earlyTerminationFee, feeItemShapeOk) && optional(schedule.disclosureNote, (note) => typeof note === "string"));
}

/**
 * DACS-3 §8.5.2 check 4: the agreement's DeliverableRef must equal the one derived from the listing's
 * `offering.deliverable` as anchored: its kind, the sha256 hex of its whole JCS form (DACS-4 §9.3) and its
 * schemaUrl (both absent, or both present and equal). A listing without a deliverable cannot be matched.
 */
function deliverableMatchesOffering(reference: unknown, offered: unknown): boolean {
  const deliverable = rec(reference); const spec = rec(offered);
  return Boolean(deliverable && spec && deliverable.deliverableType === spec.kind &&
    deliverable.hash === sha256Hex(canonicalize(spec)) && deliverable.schemaUrl === spec.schemaUrl);
}

/** DACS-3 §8.5: bind the artifact type and every payout destination to the pinned pipeline. */
function agreementMatchesListing(agreement: Record<string, unknown>, listing: Record<string, unknown>): boolean {
  const profile = agreementProfile(agreement);
  const terms = rec(agreement.terms);
  const pipeline = arr(listing.pipeline);
  if (!profile || !terms || !Array.isArray(listing.pipeline) || pipeline.length !== listing.pipeline.length) return false;

  const commitmentKinds = pipeline.map((phase) => phase.kind).filter((kind) =>
    kind === "commit-agreement" || kind === "commit-payee-bound-agreement");
  const expectedCommitment = profile === "legacy" ? "commit-agreement" : "commit-payee-bound-agreement";
  if (commitmentKinds.length !== 1 || commitmentKinds[0] !== expectedCommitment) return false;

  // DACS-3 §8.5.2 check 7: a valid pattern must also name this listing's
  // negotiation phase, including an explicitly enabled RFQ fixed-price fallback.
  const negotiations = pipeline.filter((phase) => typeof phase.kind === "string" && phase.kind.startsWith("negotiate-"));
  if (negotiations.length !== 1) return false;
  const negotiation = negotiations[0];
  const pricing = rec(listing.pricing);
  const fixedPriceFallback = negotiation.kind === "negotiate-rfq" &&
    rec(negotiation.parameters)?.fixedPriceFallback === true && agreement.derivedFromPattern === "fixed-price" &&
    pricing?.kind === "negotiable";
  if (`negotiate-${agreement.derivedFromPattern}` !== negotiation.kind && !fixedPriceFallback) return false;

  // DACS-3 §8.5.2: fixed-price negotiation over a negotiable band selects
  // exactly its center. Canonical decimal strings avoid floating-point loss.
  if (pricing?.kind === "negotiable" && agreement.derivedFromPattern === "fixed-price") {
    const center = rec(pricing.bandCenter);
    const price = rec(terms.price);
    if (!priceTermOk(center) || !priceTermOk(price) ||
        price!.amount !== center!.amount || price!.currency !== center!.currency) return false;
  }

  if (!deliverableMatchesOffering(terms.deliverable, rec(listing.offering)?.deliverable)) return false;

  if (profile === "legacy") return terms.payoutBindings === undefined;
  if (!Array.isArray(terms.payoutBindings) || !terms.payoutBindings.every(payoutBindingShapeOk)) return false;

  const expected = pipeline.flatMap((phase, phaseIndex) => {
    if (typeof phase.kind !== "string" || !phase.kind.startsWith("pay-")) return [];
    const railId = rec(phase.parameters)?.rail;
    return typeof railId === "string" ? [JSON.stringify([railId, phaseIndex])] : [];
  });
  const actual = terms.payoutBindings.map((value) => {
    const binding = rec(value)!;
    return JSON.stringify([binding.railId, binding.phaseIndex]);
  });
  return expected.length === actual.length && new Set(actual).size === actual.length &&
    expected.every((key) => actual.includes(key));
}

export function signedScope(raw: Record<string, unknown>, kind: ArtifactKind): Record<string, unknown> {
  if (kind === "attestation") return { ...raw };
  const scope = { ...raw };
  if (kind === "bundle") {
    delete scope.signatures;
    delete scope.anchoredByRole;
  } else if (kind === "agreement") delete scope.signatures;
  else delete scope.signature;
  return scope;
}
export const artifactHash = (raw: Record<string, unknown>, kind: ArtifactKind): string => contentHash(signedScope(raw, kind));

function decodeSignature(value: unknown): Uint8Array | null {
  if (typeof value !== "string") return null;
  const hex = value.replace(/^(0x)+/i, "");
  if (/^[0-9a-fA-F]{128}$/.test(hex)) return Uint8Array.from(Buffer.from(hex, "hex"));
  try { const bytes = Buffer.from(value, "base64url"); return bytes.length === 64 ? Uint8Array.from(bytes) : null; } catch { return null; }
}
export async function verifyComponentSignature(
  raw: Record<string, unknown>,
  kind: ArtifactKind,
  signature: Record<string, unknown>,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<boolean> {
  if (kind === "attestation") return false;
  if (signature.algorithm !== "ed25519" || typeof signature.signer !== "string") return false;
  const value = decodeSignature(signature.value);
  const separator = separatorFor(raw, kind);
  if (!value || !separator) return false;
  return Boolean(await verifyPrimaryClaimSignature(
    Buffer.from(separator + artifactHash(raw, kind), "utf8"),
    value,
    signature.signer,
    signature.algorithm,
    resolveKey,
  ));
}
type BundleProfile = "legacy" | "fault";

function bundleProfile(raw: Record<string, unknown>): BundleProfile | null {
  const legacy = Object.prototype.hasOwnProperty.call(raw, "bundleVersion");
  const fault = Object.prototype.hasOwnProperty.call(raw, "faultBundleVersion");
  if (legacy === fault) return null;
  if (legacy) return raw.bundleVersion === "1" && raw.faultedParty === undefined ? "legacy" : null;
  return raw.faultBundleVersion === "1" ? "fault" : null;
}

async function verifyBundleSignature(
  raw: Record<string, unknown>,
  signature: Record<string, unknown>,
  resolveKey: ResolvePrimaryClaimKey,
): Promise<boolean> {
  const party = signature.party;
  if (signature.algorithm !== "ed25519" || typeof party !== "string") return false;
  const value = decodeSignature(signature.value);
  const profile = bundleProfile(raw);
  if (!value || !profile) return false;
  const separator = profile === "fault" ? FAULT_BUNDLE_SEPARATOR : SEPARATORS.bundle;
  return Boolean(await verifyPrimaryClaimSignature(
    Buffer.from(separator + artifactHash(raw, "bundle"), "utf8"),
    value,
    party,
    signature.algorithm,
    resolveKey,
  ));
}

function faultAttributionOk(raw: Record<string, unknown>, parties: Record<string, unknown>[]): boolean {
  if (bundleProfile(raw) !== "fault") return true;
  const anchored = raw.anchoredByRole;
  const faulted = raw.faultedParty;
  const roles = new Set(parties.map((party) => party.role));
  if (raw.outcome === "completed" || raw.outcome === "failed-substrate") return faulted === "none";
  if (raw.outcome === "failed-perm" || raw.outcome === "aborted-by-self") return faulted === anchored;
  if (raw.outcome === "failed-counterparty" || raw.outcome === "aborted-by-other") {
    return typeof faulted === "string" && roles.has(faulted) && faulted !== anchored;
  }
  return false;
}

export function isCurrentRef(value: unknown): value is CurrentRef {
  const ref = rec(value); const anchor = rec(ref?.anchor);
  return Boolean(anchor && anchor.kind === "storage-program" && typeof anchor.locator === "string" && /^stor-[0-9a-f]{40}$/.test(anchor.locator) && wireSha256Ok(ref?.contentHash));
}
function shapeOk(raw: Record<string, unknown>, kind: ArtifactKind): boolean {
  if (kind === "agreement") {
    const profile = agreementProfile(raw);
    const terms = rec(raw.terms);
    return Boolean(profile && typeof raw.jobId === "string" && rec(raw.listingRef) !== null &&
      typeof raw.derivedFromPattern === "string" && AGREEMENT_PATTERNS.has(raw.derivedFromPattern) &&
      unixMsOk(raw.generatedAt) && Array.isArray(raw.parties) && agreementPartyRolesOk(raw.parties) && raw.parties.every(agreementPartyShapeOk) &&
      terms && deliverableRefShapeOk(terms.deliverable) && unixMsOk(terms.deadline) && priceTermOk(terms.price) && optional(terms.feeSchedule, (schedule) => feeScheduleShapeOk(schedule, terms.price)) &&
      (profile === "legacy"
        ? terms.payoutBindings === undefined
        : Array.isArray(terms.payoutBindings) && terms.payoutBindings.every(payoutBindingShapeOk)));
  }
  if (kind === "evidence") return raw.evidenceVersion === "1" && typeof raw.jobId === "string" && typeof raw.phase === "string" && (raw.outcome === "success" || raw.outcome === "failure") && typeof raw.observedAt === "number" && (raw.amendmentRefs === undefined || Array.isArray(raw.amendmentRefs)) && (raw.attestationRef === undefined || isCurrentRef(raw.attestationRef));
  if (kind === "verify-result") return raw.resultVersion === "1" && typeof raw.scheme === "string" && typeof raw.identifier === "string" && typeof raw.verifiedAt === "number" && inSet(raw.decision, DECISIONS) && isCurrentRef(raw.attestation);
  if (kind === "composite") {
    const supplementary = arr(raw.supplementary);
    return raw.recordVersion === "1" && typeof raw.jobId === "string" && typeof raw.evaluatedParty === "string" && inSet(raw.overallDecision, DECISIONS) && Array.isArray(raw.freshness) && Array.isArray(raw.dealSpecific) && Array.isArray(raw.supplementary) && supplementary.length === raw.supplementary.length && supplementary.every((signal) => typeof signal.source === "string" && typeof signal.signalType === "string" && (typeof signal.value === "number" || typeof signal.value === "string") && typeof signal.observedAt === "number" && (signal.attestation === undefined ? signal.source !== "external" : isCurrentRef(signal.attestation)));
  }
  if (kind === "rating") return raw.ratingVersion === "1" && typeof raw.jobId === "string" && typeof raw.rater === "string" && typeof raw.target === "string" && (raw.targetRole === "buyer" || raw.targetRole === "seller") && Number.isInteger(raw.value) && Number(raw.value) >= 1 && Number(raw.value) <= 5 && typeof raw.ratedAt === "number" && (typeof raw.freeText !== "string" || raw.freeText.length <= 1000);
  return true;
}
async function signatureOk(
  raw: Record<string, unknown>,
  kind: ArtifactKind,
  resolveKey: ResolvePrimaryClaimKey,
): Promise<boolean> {
  if (kind === "agreement") {
    const signatures = arr(raw.signatures);
    if (raw.signature !== undefined || !Array.isArray(raw.signatures) || signatures.length !== raw.signatures.length) return false;
    const checks = await Promise.all(signatures.map((signature) => verifyComponentSignature(
      raw, kind, { ...signature, signer: signature.signer ?? signature.party }, resolveKey,
    )));
    if (!checks.every(Boolean)) return false;
    const parties = arr(raw.parties);
    const required = parties.filter((party) => party.role === "buyer" || party.role === "seller")
      .map((party) => typeof party.primaryClaim === "string" ? canonicalSigningIdentity(party.primaryClaim) : null);
    const valid = new Set(signatures.map((signature) => signature.signer ?? signature.party)
      .filter((claim): claim is string => typeof claim === "string")
      .map(canonicalSigningIdentity));
    return required.length === 2 && required.every((claim) => claim !== null && valid.has(claim));
  }
  if (raw.signatures !== undefined) return false;
  const signature = rec(raw.signature);
  if (kind === "rating" && (
    typeof signature?.signer !== "string" || typeof raw.rater !== "string" ||
    canonicalSigningIdentity(signature.signer) !== canonicalSigningIdentity(raw.rater)
  )) return false;
  return Boolean(signature && await verifyComponentSignature(raw, kind, signature, resolveKey));
}

/** Discovery uses the same agreement shape and required-party signature gates as graph resolution. */
export async function verifiedDiscoveryAgreement(raw: Record<string, unknown>): Promise<boolean> {
  try {
    return shapeOk(raw, "agreement") && await signatureOk(raw, "agreement", resolveDemosPrimaryClaimKey);
  } catch { return false; }
}

type RefFailureCause = "bad-ref" | "read-failed" | "too-large" | "shape" | "hash-mismatch" | "signature";
type RefResolution = { ok: true; artifact: ResolvedEvidence } | { ok: false; cause: RefFailureCause };

async function resolveRef(kind: ArtifactKind, ref: unknown, deps: EvidenceGraphDeps): Promise<RefResolution> {
  if (!isCurrentRef(ref)) return { ok: false, cause: "bad-ref" };
  const hash = ref.contentHash;
  let raw: Record<string, unknown> | null;
  try { raw = await deps.read(ref.anchor.locator); }
  catch { return { ok: false, cause: "read-failed" }; }
  // The reader exposes only object/null: its underlying refusal causes are unavailable here.
  if (!raw) return { ok: false, cause: "read-failed" };
  if (!withinArtifactLimit(raw)) return { ok: false, cause: "too-large" };
  if (kind !== "attestation" && !shapeOk(raw, kind)) return { ok: false, cause: "shape" };
  if ((kind === "attestation" ? contentHash(raw) : artifactHash(raw, kind)) !== hash) return { ok: false, cause: "hash-mismatch" };
  if (kind !== "attestation" && !(await signatureOk(raw, kind, deps.resolvePrimaryClaimKey ?? resolveDemosPrimaryClaimKey))) {
    return { ok: false, cause: "signature" };
  }
  return { ok: true, artifact: { kind, ref, locator: ref.anchor.locator, raw, contentHash: hash } };
}

export async function buildCurrentEvidenceGraph(bundleLocator: string, deps: EvidenceGraphDeps): Promise<EvidenceGraph> {
  const raw = await deps.read(bundleLocator);
  // A failed graph carries no content hash: a rejected bundle is never hashed again.
  const fail = (reason: string): EvidenceGraph => ({ profile: "dacs-v0.1", ok: false, reason, bundle: raw ?? {}, bundleContentHash: "", signaturesVerified: false, refsVerified: false, artifacts: [], ratings: [] });
  try {
    return await verifyCurrentEvidenceGraph(raw, deps, fail);
  } catch {
    // Untrusted bundle or referenced content that cannot be canonicalized or read fails closed.
    return fail("bundle or a referenced artifact could not be processed");
  }
}

async function verifyCurrentEvidenceGraph(
  raw: Record<string, unknown> | null,
  deps: EvidenceGraphDeps,
  fail: (reason: string) => EvidenceGraph,
): Promise<EvidenceGraph> {
  const resolveKey = deps.resolvePrimaryClaimKey ?? resolveDemosPrimaryClaimKey;
  const phases = arr(raw?.phaseSummary);
  const phaseIndexes = phases.map((phase) => phase.index);
  if (!raw || !withinArtifactLimit(raw) || raw.signature !== undefined || !bundleProfile(raw) || typeof raw.jobId !== "string" || !inSet(raw.outcome, OUTCOMES) || !inSet(raw.anchoredByRole, BUNDLE_ROLES) || !rec(raw.listingRef) || arr(raw.parties).length < 2 || !Array.isArray(raw.phaseSummary) || phases.length !== raw.phaseSummary.length || phases.some((phase) => !Number.isSafeInteger(phase.index) || Number(phase.index) < 0 || typeof phase.kind !== "string" || !inSet(phase.outcome, PHASE_OUTCOMES) || (phase.errorClass !== undefined && !inSet(phase.errorClass, ERROR_CLASSES))) || new Set(phaseIndexes).size !== phaseIndexes.length || !Array.isArray(raw.vetRecords) || !Array.isArray(raw.settlementEvidence) || (raw.ratingRefs !== undefined && !Array.isArray(raw.ratingRefs)) || (raw.amendments !== undefined && (!Array.isArray(raw.amendments) || raw.amendments.length > 0)) || !Number.isSafeInteger(raw.recipeRegistryVersion) || Number(raw.recipeRegistryVersion) < 1 || !Number.isSafeInteger(raw.railRegistryVersion) || Number(raw.railRegistryVersion) < 1 || typeof raw.finalisedAt !== "number") return fail("invalid current DACS-5 bundle shape");
  const signatures = arr(raw.signatures); const parties = arr(raw.parties);
  if (new Set(parties.map((party) => party.role)).size !== parties.length ||
      !parties.some((party) => party.role === "buyer") || !parties.some((party) => party.role === "seller") ||
      parties.some((party) => !inSet(party.role, BUNDLE_ROLES) || typeof party.primaryClaim !== "string" || !wireSha256Ok(party.bundleHash))) return fail("invalid or duplicate bundle parties");
  if (!faultAttributionOk(raw, parties)) return fail("invalid fault attribution");
  if (!Array.isArray(raw.signatures) || signatures.length !== raw.signatures.length) {
    return fail("bundle signatures contain malformed entries");
  }
  const signatureChecks = await Promise.all(signatures.map(async (signature) => ({
    party: signature.party,
    valid: await verifyBundleSignature(raw, signature, resolveKey),
  })));
  const validParties = signatureChecks.filter((check) => check.valid && typeof check.party === "string")
    .map((check) => check.party as string);
  const signaturesVerified = bundleSignerPolicy(raw, validParties,
    signatureChecks.length > 0 && signatureChecks.every((check) => check.valid));
  if (!signaturesVerified) return fail("required current bundle signatures are missing or invalid");

  const abort = raw.outcome === "aborted-by-self" || raw.outcome === "aborted-by-other";

  const artifacts: ResolvedEvidence[] = [];
  const topLevelLocators = new Map<string, { kind: ArtifactKind; hash: string }>();
  const strictTopLevelHashes = new Set<string>();
  const reserveTopLevelRef = (kind: ArtifactKind, value: unknown): "new" | "duplicate-rating" | "invalid" => {
    if (!isCurrentRef(value)) return "invalid";
    const locator = value.anchor.locator;
    const hash = value.contentHash;
    const existing = topLevelLocators.get(locator);
    if (existing) {
      return kind === "rating" && existing.kind === "rating" && existing.hash === hash
        ? "duplicate-rating" : "invalid";
    }
    if (kind !== "rating" && strictTopLevelHashes.has(hash)) return "invalid";
    topLevelLocators.set(locator, { kind, hash });
    if (kind !== "rating") strictTopLevelHashes.add(hash);
    return "new";
  };
  let agreement: Record<string, unknown> | undefined;
  if (raw.agreementRef !== undefined) {
    if (reserveTopLevelRef("agreement", raw.agreementRef) !== "new") return { ...fail("duplicate or invalid top-level reference"), signaturesVerified };
    const resolution = await resolveRef("agreement", raw.agreementRef, deps);
    if (!resolution.ok) return { ...fail(`agreement reference failed: ${resolution.cause}`), signaturesVerified };
    const resolved = resolution.artifact;
    if (resolved.raw.jobId !== raw.jobId) return { ...fail("agreement belongs to another job"), signaturesVerified };
    artifacts.push(resolved); agreement = resolved.raw;
  } else if (!abort) return { ...fail("non-abort bundle has no agreement"), signaturesVerified };
  for (const [kind, refs] of [["evidence", raw.settlementEvidence], ["composite", raw.vetRecords], ["rating", raw.ratingRefs]] as Array<[ArtifactKind, unknown]>) {
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (artifacts.length >= MAX_GRAPH_ARTIFACTS) return { ...fail("evidence graph exceeds size limit"), signaturesVerified };
      const reserved = reserveTopLevelRef(kind, ref);
      if (reserved === "invalid") return { ...fail("duplicate or invalid top-level reference"), signaturesVerified };
      if (reserved === "duplicate-rating") continue;
      const resolution = await resolveRef(kind, ref, deps);
      if (!resolution.ok) return { ...fail(`${kind} reference failed: ${resolution.cause}`), signaturesVerified };
      const resolved = resolution.artifact;
      if ((kind === "evidence" || kind === "rating" || kind === "composite") && resolved.raw.jobId !== raw.jobId) return { ...fail(`${kind} belongs to another job`), signaturesVerified };
      if (kind === "rating") {
        const target = parties.find((party) => sameSigningIdentity(party.primaryClaim, resolved.raw.target));
        if (!parties.some((party) => sameSigningIdentity(party.primaryClaim, resolved.raw.rater)) ||
            !target || target.role !== resolved.raw.targetRole) {
          return { ...fail("rating party binding failed"), signaturesVerified };
        }
      }
      if (kind === "evidence" && !parties.some((party) =>
        sameSigningIdentity(party.primaryClaim, rec(resolved.raw.signature)?.signer))) {
        return { ...fail("evidence signer is not a session party"), signaturesVerified };
      }
      artifacts.push(resolved);
    }
  }
  // Resolve the transitive evidence graph, not only the bundle's first-level
  // pointers. Cycles and repeated refs collapse only when kind, locator, and
  // content hash all agree.
  const seen = new Map(artifacts.map((artifact) => [
    `${artifact.kind}\n${artifact.locator}`, artifact.contentHash,
  ]));
  let graphLimitExceeded = false;
  type NestedResolution = { ok: true } | { ok: false; cause?: RefFailureCause };
  const nestedFailure = (reason: string, result: NestedResolution): EvidenceGraph => ({
    ...fail(graphLimitExceeded ? "evidence graph exceeds size limit"
      : `${reason}${!result.ok && result.cause ? `: ${result.cause}` : ""}`), signaturesVerified,
  });
  const addNested = async (kind: ArtifactKind, value: unknown): Promise<NestedResolution> => {
    if (!isCurrentRef(value)) return { ok: false, cause: "bad-ref" };
    const key = `${kind}\n${value.anchor.locator}`;
    const hash = value.contentHash;
    if (seen.has(key)) return { ok: seen.get(key) === hash };
    if (artifacts.length >= MAX_GRAPH_ARTIFACTS) { graphLimitExceeded = true; return { ok: false }; }
    const resolution = await resolveRef(kind, value, deps); if (!resolution.ok) return resolution;
    const nested = resolution.artifact;
    if ((kind === "evidence" || kind === "composite") && nested.raw.jobId !== raw.jobId) return { ok: false };
    if (kind === "evidence" && !parties.some((party) =>
      sameSigningIdentity(party.primaryClaim, rec(nested.raw.signature)?.signer))) return { ok: false };
    seen.set(key, nested.contentHash); artifacts.push(nested); return { ok: true };
  };
  for (let index = 0; index < artifacts.length; index++) {
    const artifact = artifacts[index];
    if (artifact.kind === "composite") {
      for (const key of ["freshness", "dealSpecific"] as const) for (const value of Array.isArray(artifact.raw[key]) ? artifact.raw[key] as unknown[] : []) {
        const result = await addNested("verify-result", value);
        if (!result.ok) return nestedFailure("nested VerifyResult reference failed", result);
      }
      for (const signal of arr(artifact.raw.supplementary)) if (signal.attestation !== undefined) {
        const result = await addNested("attestation", signal.attestation);
        if (!result.ok) return nestedFailure("supplementary attestation reference failed", result);
      }
    }
    if (artifact.kind === "evidence") {
      if (artifact.raw.attestationRef !== undefined) {
        const result = await addNested("attestation", artifact.raw.attestationRef);
        if (!result.ok) return nestedFailure("delivery attestation reference failed", result);
      }
      for (const value of Array.isArray(artifact.raw.amendmentRefs) ? artifact.raw.amendmentRefs as unknown[] : []) {
        const result = await addNested("evidence", value);
        if (!result.ok) return nestedFailure("settlement amendment reference failed", result);
      }
      for (const key of ["supersedesEvidenceRef", "amendsEvidenceRef"] as const) if (artifact.raw[key] !== undefined) {
        const result = await addNested("evidence", artifact.raw[key]);
        if (!result.ok) return nestedFailure("settlement evidence chain failed", result);
      }
    }
    if (artifact.kind === "verify-result") {
      const result = await addNested("attestation", artifact.raw.attestation);
      if (!result.ok) return nestedFailure("VerifyResult attestation reference failed", result);
    }
  }
  const verifiedPhaseRefs = new Set(artifacts.filter((artifact) => artifact.ref &&
    (artifact.kind === "evidence" || artifact.kind === "verify-result" || artifact.kind === "composite")).map((artifact) =>
    `${artifact.ref!.anchor.locator}\n${artifact.ref!.contentHash}`));
  for (const phase of arr(raw.phaseSummary)) {
    if (phase.attestationRef === undefined) continue;
    if (!isCurrentRef(phase.attestationRef) ||
        !verifiedPhaseRefs.has(`${phase.attestationRef.anchor.locator}\n${phase.attestationRef.contentHash}`)) {
      return { ...fail("phase attestation reference is outside the verified graph"), signaturesVerified };
    }
  }
  if (artifacts.length >= MAX_GRAPH_ARTIFACTS) return { ...fail("evidence graph exceeds size limit"), signaturesVerified };
  const listingRef = rec(raw.listingRef)!;
  const listed = await deps.resolveListing(listingRef);
  if (listed && "refusal" in listed) return { ...fail(`listing reference failed: ${listed.refusal}`), signaturesVerified };
  const verifiedListing = listed && await verifyReferencedListing(listed, resolveKey);
  if (!verifiedListing || !wireSha256Ok(listingRef.contentHash) || verifiedListing.contentHash !== listingRef.contentHash || !exactListingTuple(listingRef, listed.raw)) return { ...fail("listing reference failed"), signaturesVerified };
  // The indexer resolves within one seller's catalog. Check that association
  // independently when the browser receives a native record from the proxy.
  const seller = parties.find(p => p.role === "seller")?.primaryClaim;
  if (listed.rigAnchor && (typeof seller !== "string" ||
      canonicalSigningIdentity(verifiedListing.sellerClaim) !== canonicalSigningIdentity(seller))) {
    return { ...fail("listing seller binding failed"), signaturesVerified };
  }
  if (agreement && JSON.stringify(agreement.listingRef) !== JSON.stringify(raw.listingRef)) return { ...fail("agreement listing binding failed"), signaturesVerified };
  if (agreement) {
    const agreementParties = arr(agreement.parties);
    if (!["buyer", "seller"].every((role) => agreementParties.some((candidate) =>
      candidate.role === role && parties.some((party) =>
        party.role === role && sameSigningIdentity(party.primaryClaim, candidate.primaryClaim))))) {
      return { ...fail("agreement party binding failed"), signaturesVerified };
    }
    if (!agreementMatchesListing(agreement, listed.raw)) {
      return { ...fail("agreement artifact does not match the pinned listing pipeline"), signaturesVerified };
    }
  }
  artifacts.push({ kind: "listing", locator: listed.locator, raw: listed.raw, contentHash: verifiedListing.contentHash });
  const authenticated: EvidenceGraph = { profile: "dacs-v0.1", ok: true, bundle: raw,
    bundleContentHash: artifactHash(raw, "bundle"), signaturesVerified, refsVerified: false, artifacts,
    agreement, listing: listed.raw, ratings: artifacts.filter(artifact => artifact.kind === "rating").map(artifact => artifact.raw) };
  const lifecycle = currentLifecycle(raw, listed.raw);
  if (lifecycle === "pre-commit") {
    const validity = rec(listed.raw.validity);
    const now = Date.now();
    if ((typeof validity?.notBefore === "number" && validity.notBefore > now) ||
        (typeof validity?.notAfter === "number" && validity.notAfter < now)) {
      return { ...authenticated, reason: "pre-commit Listing is outside signed validity" };
    }
    return { ...authenticated, refsVerified: true, credit: { kind: "pre-commit" } };
  }
  if (lifecycle === "refused" || !agreement) return { ...authenticated, reason: "unsupported terminal lifecycle" };
  const context = makeCommitmentContext(raw, agreement, listed, artifactHash(agreement, "agreement"));
  if (!context) return { ...authenticated, reason: "invalid commitment context" };
  // Discovery compatibility does not establish settlement semantics. This
  // pairing needs agreement/deliverable, payment/finality and delivery adapters
  // before either signed copy can contribute a verified outcome or volume.
  // Include the RFQ fixed-price fallback and both agreement/bundle profiles.
  if (rec(listed.raw.pricing)?.kind === "negotiable" && agreement?.derivedFromPattern === "fixed-price") {
    return { ...authenticated, reason: "semantic settlement verification is unsupported for fixed-price agreements on negotiable listings" };
  }
  const commitment = await verifyListingCommitment(context, deps.commitment, resolveKey);
  return { ...authenticated, refsVerified: commitment.ok, credit: { kind: "committed", context },
    ...(!commitment.ok ? { reason: commitment.reason, errorCause: commitment.cause } : {}) };
}

export function agreementPrice(agreement: Record<string, unknown> | undefined): { amount: string; currency: string } | null {
  const price = rec(rec(agreement?.terms)?.price);
  return priceTermOk(price) ? { amount: price!.amount as string, currency: price!.currency as string } : null;
}
