import { listingCreateProof } from "./rigListingCreate.js";
import { SettledWrites } from "./listingVersions.js";
import { directoryRig, demosRpc } from "./rig.js";
import { confirmedBlockIncludes, parseConfirmedBlock, type ConfirmedBlock as FinalityConfirmedBlock } from "./listingFinality.js";
/**
 * Chain scanner — PASSIVE discovery. Walks the node's transaction history,
 * spots storage-program writes, and classifies anchored DACS artifacts by
 * their self-describing program names:
 *
 *   dacs1:listing:<did>:<serviceId>   → a listing  (owner = the seller)
 *   dacs5:bundle:<jobId>              → a buyer-anchored deal bundle
 *   dacs5:bundle:seller:<jobId>       → the seller's counter-signed copy
 *
 * Deal → seller attribution: the buyer-anchored agreement at
 * `dacs3:agreement:<jobId>` (owner-scoped to the bundle's owner) names the
 * seller. So one scan discovers agents nobody registered, their listings,
 * and their verifiable deal history — the catalog grows without submissions.
 *
 * Shape-defensive: the tx envelope is deep-walked for storage addresses
 * rather than assuming one schema (testnet payloads vary across versions).
 */
import { boundedJson, parseWireJson, storageArtifactResponseJson, storageResponseJson, StorageResponseTooLarge, MAX_STORAGE_OWNER_LENGTH, MAX_STORAGE_NAME_LENGTH } from "./artifactLimits.js";
import { verifiedDiscoveryAgreement } from "./evidenceGraph.js";
import { isLegacyMvpAgreementDocument } from "@kynesyslabs/dacs/artifacts";
import { RawJsonAdmissionError } from "@kynesyslabs/dacs/canonical";
import { verifyReferencedArtifactSignature } from "./bundlePolicy.js";
import { canonicalDemosAgentClaim } from "./claimRef.js";
import { programBindingKey } from "./store.js";
import { discoveredDealKey } from "./scanState.js";
import { agreementRail } from "./agreementMetadata.js";
import {
  catalogBundleBindings,
  verifyBundleBinding,
} from "./bundleBinding.js";
import type { BundleBinding, RegisteredDeal, RigCreateCheck, RigCreateChecks } from "./types.js";
import { contentHash, storedValueHash } from "./canonical.js";
import { deriveStorageAddress } from "./chain.js";
import { finalityRule, isTipId, MAX_FINALITY_WINDOW, observeTip, settledTip, type TipObservation } from "./scanFinality.js";

const RPC = demosRpc();
/** Maximum distinct blocks read per scan pass to verify rig Listing CREATE inclusion. Includes repeated checks. */
export const MAX_RIG_CREATE_BLOCK_READS = 256;
const BLOCK_READ_TIMEOUT_MS = 15_000;
const nonNegativeInt = (value: unknown, fallback: number): number => {
  const parsed = Number(value); return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

/** The transaction a position covers last and the block it is in. */
export interface PositionBlock { txId: number; transactionHash: string | null; number: number | null; hash?: string }

export interface ScannedArtifacts {
  /** listing anchor address → owner address */
  listings: Map<string, string>;
  settledWrites: SettledWrites;
  rigListingCreates?: Record<string, string>;
  /**
   * Set only when the block limit or an unreadable block stopped a rig scan that had walked its whole
   * window: every Listing CREATE up to this transaction had its block read, in this run or an earlier one.
   */
  rigCreatesCheckedThrough?: number;
  /** Rig Listing CREATEs still waiting for inclusion. */
  rigCreatesOwed?: RigCreateCheck[];
  /**
   * The newest settled transaction this scan's position covers, its hash and the block it names (each null when
   * it gives none), and that block's hash when the scan read the block and found the transaction listed in it.
   * Undefined when the scan saw no such transaction.
   */
  positionBlock?: PositionBlock;
  /** buyer owner + jobId (discoveredDealKey) → discovered deal (buyer-anchored bundle + owners) */
  deals: Map<string, RegisteredDeal & { sellerFromAgreement?: string }>;
  /** owner + programName → observed native address. */
  programs: Map<string, string | null>;
  /** listing content hash → every revocation candidate seen in this window, oldest first. */
  revocations: Map<string, string[]>;
  /** listing content hash → markers carried by confirmed CREATEs whose storage could not be read. */
  unreadRevocationMarkers: Map<string, Array<{ locator: string; marker: Record<string, unknown> }>>;
  /** jobId → BB-4-verified BundleBindings discovered in this scan window. */
  bundleBindings: Map<string, BundleBinding[]>;
  /** jobId + role keys whose deterministic total-work cap was exhausted. */
  bundleBindingOverflow: Set<string>;
  omittedBindings: number;
  txsScanned: number;
  /** Highest tx id observed — the next pass's cursor. */
  highestTxId: number;
  /** True only when the walk reached sinceTxId/genesis rather than maxTxs/error. */
  complete: boolean;
  /** Diagnostic tip; never inferred from the scan cursor. */
  chainTip: number | null;
  /** Null unless the scan actually observed a valid tip. */
  observedTip: number | null;
  /** First sighting of the newest id to store with the scan state; null when no valid tip was read. */
  tipObservation: TipObservation | null;
  observations: Array<{ locator: string; kind: string; profile: string; owner?: string; contentHash?: string; observedAt: number; anchorTime?: number; data?: Record<string, unknown>; rejected?: boolean }>;
  failures: Array<{ locator: string; kind: string; code: string; message: string }>;
  scanError?: string;
}

interface StorageRead {
  success?: boolean;
  owner?: string;
  programName?: string;
  data?: Record<string, unknown>;
  errorCode?: string;
  failureCode?: StorageReadFailureCode;
  /** Code of the SDK raw JSON admission that refused the reply; `data` is then withheld. */
  admissionRefusal?: string;
}

export type StorageReadFailureCode =
  | "STORAGE_NOT_FOUND"
  | "STORAGE_NOT_PUBLIC"
  | "STORAGE_RPC_UNAVAILABLE"
  | "STORAGE_INVALID_RESPONSE"
  | "ARTIFACT_REJECTED";

/** Safe cause classification; response bodies and upstream text are never persisted. */
export function storageReadFailureCode(status: number, errorCode?: string): StorageReadFailureCode {
  const normalized = typeof errorCode === "string" ? errorCode.trim().toUpperCase() : undefined;
  // A server-side or transport-class status remains retryable even if an
  // untrusted error body happens to carry a terminal-looking code.
  if (status >= 500 || status < 100) return "STORAGE_RPC_UNAVAILABLE";
  // Only the node's own answer is dead-lettered at once and read again on the slow schedule: NOT_FOUND
  // on a 404, PERMISSION_DENIED on a 403. Any other 4xx (a proxy's, a wrong route's; the node never
  // answers 401) keeps the fast retries, so an artifact such as a revocation marker is not held back (RB-6).
  if (status === 404) return normalized === "NOT_FOUND" ? "STORAGE_NOT_FOUND" : "STORAGE_RPC_UNAVAILABLE";
  if (status === 403) return normalized === "PERMISSION_DENIED" ? "STORAGE_NOT_PUBLIC" : "STORAGE_RPC_UNAVAILABLE";
  if (status === 401) return "STORAGE_RPC_UNAVAILABLE";
  return status >= 200 && status < 300 ? "STORAGE_INVALID_RESPONSE" : "STORAGE_RPC_UNAVAILABLE";
}

export async function readStorage(address: string, attempts = 3): Promise<StorageRead> {
  // Scanner reads use native locators only. Reject malformed input locally; an HTTP 400 for a
  // valid locator says nothing about the program's existence and must remain retryable.
  if (!/^stor-[0-9a-f]{40}$/.test(address)) return { success: false, failureCode: "ARTIFACT_REJECTED" };
  let lastFailure: StorageReadFailureCode = "STORAGE_RPC_UNAVAILABLE";
  const boundedAttempts = Number.isSafeInteger(attempts) && attempts >= 1 && attempts <= 5 ? attempts : 3;
  for (let attempt = 1; attempt <= boundedAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${RPC}/storage-program/${address}`, { redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      lastFailure = "STORAGE_RPC_UNAVAILABLE";
      if (attempt < boundedAttempts) await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** (attempt - 1)));
      continue;
    }

    const statusFailure = storageReadFailureCode(res.status);
    if (statusFailure === "STORAGE_NOT_FOUND" || statusFailure === "STORAGE_NOT_PUBLIC") {
      return { success: false, failureCode: statusFailure };
    }
    let body: StorageRead | null = null;
    let refusal: RawJsonAdmissionError | undefined;
    try {
      const admitted = await storageArtifactResponseJson(res);
      body = admitted.reply as StorageRead;
      refusal = admitted.refusal;
    } catch (error) {
      if (error instanceof StorageResponseTooLarge) return { success: false, failureCode: "ARTIFACT_REJECTED" };
    }
    const failure = storageReadFailureCode(res.status, body?.errorCode);
    if (failure === "STORAGE_NOT_FOUND" || failure === "STORAGE_NOT_PUBLIC") {
      return { success: false, failureCode: failure };
    }
    if (res.ok && body?.success && typeof body.programName === "string" && body.programName &&
      typeof body.owner === "string" && body.owner) {
      // A well-formed read whose content fails the artifact policy is a rejection, which depends
      // only on the stored content. DACS programs require object data; unrelated primitive
      // payloads remain unclassified storage.
      if (body.programName.length > MAX_STORAGE_NAME_LENGTH || body.owner.length > MAX_STORAGE_OWNER_LENGTH ||
        (body.data != null && !objectValue(body.data) && /^dacs[0-9]+[:-]/.test(body.programName))) {
        return { success: false, failureCode: "ARTIFACT_REJECTED" };
      }
      // A refused reply keeps its metadata so the locator is recorded as rejected, never its data.
      // The refusal code is set after the spread so a reply member of the same name cannot supply it.
      return {
        ...body,
        data: refusal ? undefined : objectValue(body.data) ?? undefined,
        admissionRefusal: refusal?.code,
      };
    }
    lastFailure = failure;
    if (attempt < boundedAttempts) await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** (attempt - 1)));
  }
  return { success: false, failureCode: lastFailure };
}

/**
 * Deep-walk any value collecting Demos-native `stor-…` addresses.
 *
 * DACS-5 logical bundle addresses carry 64 hex characters while Demos-native
 * locators carry 40. The trailing boundary is security-significant: without
 * it a logical address is silently truncated into a different, usually
 * unreadable native locator.
 */
export function collectNativeStorageAddresses(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 8 || value == null) return;
  if (typeof value === "string") {
    for (const m of value.matchAll(/stor-[0-9a-f]{40}(?![0-9a-f])/g)) out.add(m[0]);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectNativeStorageAddresses(v, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectNativeStorageAddresses(v, out, depth + 1);
    }
  }
}

const didOf = (address: string): string =>
  `did:demos:agent:${address.replace(/^0x/, "")}`;

/**
 * Admit every candidate locator once. Discovery is never bounded by count: the
 * indexer bounds verification work per pass and drops a locator only after it
 * was read and rejected (REVOCATION_VERIFICATIONS_PER_PASS).
 */
export function addRevocationCandidate(revocations: Map<string, Set<string>>, listingHash: string, address: string): void {
  const candidates = revocations.get(listingHash) ?? new Set<string>();
  candidates.add(address);
  revocations.set(listingHash, candidates);
}

/**
 * Identify a DACS-1 revocation marker from its signed value, never from the
 * implementation-defined StorageProgram name. This is discovery only; the
 * indexer still performs the complete RB-4 hash, tuple, signer and signature
 * verification before publishing a revocation.
 */
export function isListingRevocationCandidate(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const marker = value as Record<string, unknown>;
  const signature = marker.signature;
  if (!signature || typeof signature !== "object" || Array.isArray(signature)) return false;
  const signed = signature as Record<string, unknown>;
  return (
    typeof marker.listingId === "string" &&
    /^[A-Za-z0-9._~-]{1,128}$/.test(marker.listingId) &&
    Number.isSafeInteger(marker.listingVersion) &&
    Number(marker.listingVersion) > 0 &&
    typeof marker.listingContentHash === "string" &&
    /^[0-9a-fA-F]{64}$/.test(marker.listingContentHash) &&
    typeof marker.revokedAt === "number" &&
    Math.abs(marker.revokedAt) <= Number.MAX_SAFE_INTEGER &&
    (marker.reason === undefined || typeof marker.reason === "string") &&
    (signed.algorithm === "ed25519" ||
      signed.algorithm === "ecdsa-secp256k1" ||
      signed.algorithm === "sr1-aggregate") &&
    typeof signed.signer === "string" &&
    typeof signed.value === "string"
  );
}

/** Unauthenticated nodeCall (plain fetch — no demosdk in the scan path). */
async function nodeCall(message: string, data: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
  const res = await fetch(RPC + "/", { redirect: "error",
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      method: "nodeCall",
      params: [{ type: "nodeCall", message, sender: null, receiver: null, timestamp: null, data, extra: "" }],
    }),
  });
  const json = await storageResponseJson(res) as { result?: number; response?: unknown } | null;
  if (json?.result !== 200) throw new Error(`nodeCall ${message} → ${json?.result}`);
  return json.response;
}

// A smaller request starts at exactly the same transaction, with the same
// response ceiling and the time left on the original deadline.
async function transactionPage(start: number | "latest", limit: number, deadline = Date.now() + 30_000) {
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("transaction page read timed out");
    try {
      const rows = await nodeCall("getTransactions", { start, limit }, remaining);
      if (!Array.isArray(rows)) throw new Error("invalid transaction page");
      return { rows: rows as unknown[], limit };
    } catch (error) {
      if (!(error instanceof StorageResponseTooLarge) || limit === 1) throw error;
      limit = Math.floor(limit / 2);
    }
  }
}

/**
 * A revocation marker named by a confirmed CREATE whose storage read failed. The address is
 * derived from the sender, name, nonce and salt, so the sender is the program's owner; the
 * listing hash and the marker value come from the transaction, and its declared signer must
 * be the sender. None of this is authenticated: the node reports it. The reindex queues the
 * anchor as a revocation candidate under the sender, which holds only the sender's own Listing,
 * and the indexer publishes `revoked` only from a read of the anchored marker.
 */
export function unreadRevocationCreate(value: unknown, parsedEnvelope?: Record<string, unknown> | null): { locator: string; listingHash: string; marker: Record<string, unknown> } | null {
  const tx = objectValue(value);
  if (!tx || tx.status !== "confirmed" || tx.type !== "storageProgram") return null;
  if (typeof tx.to !== "string" || !/^stor-[0-9a-f]{40}$/.test(tx.to)) return null;
  const envelope = parsedEnvelope === undefined ? parsedObject(tx.content) : parsedEnvelope;
  if (!envelope || envelope.type !== "storageProgram" || envelope.to !== tx.to) return null;
  // The node reports the nonce as a number or a decimal string.
  const nonce = typeof envelope.nonce === "string" && /^\d{1,15}$/.test(envelope.nonce) ? Number(envelope.nonce) : envelope.nonce;
  if (typeof envelope.from !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(envelope.from) || !Number.isSafeInteger(nonce)) return null;
  if (!Array.isArray(envelope.data) || envelope.data.length !== 2 || envelope.data[0] !== "storageProgram") return null;
  const write = objectValue(envelope.data[1]);
  if (!write || write.operation !== "CREATE_STORAGE_PROGRAM" || write.storageAddress !== tx.to) return null;
  if (typeof write.programName !== "string" || typeof write.salt !== "string") return null;
  if (deriveStorageAddress(envelope.from, write.programName, Number(nonce), write.salt) !== tx.to) return null;
  if (!isListingRevocationCandidate(write.data) || boundedJson(write.data) === null) return null;
  const marker = write.data as Record<string, unknown>;
  const owner = `0x${envelope.from.replace(/^0x/, "").toLowerCase()}`;
  const signer = canonicalDemosAgentClaim(String((marker.signature as Record<string, unknown>).signer));
  if (signer !== canonicalDemosAgentClaim(didOf(owner))) return null;
  return { locator: tx.to, listingHash: String(marker.listingContentHash).toLowerCase(), marker };
}

interface StorageWriteCandidate {
  locator: string;
  contentHash: string;
  blockNumber: number;
  transactionHash: string;
}

/**
 * One bounded RPC block read. Returns null only when the node answers that it has no such block; throws
 * when the node cannot be read or its answer has another form.
 */
export async function readBlock(blockNumber: number): Promise<unknown> {
  const res = await fetch(RPC + "/", {
    redirect: "error",
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(BLOCK_READ_TIMEOUT_MS),
    body: JSON.stringify({
      method: "nodeCall",
      params: [{ type: "nodeCall", message: "getBlockByNumber", sender: null, receiver: null, timestamp: null, data: { blockNumber }, extra: "" }],
    }),
  });
  if (!res.ok) throw new Error(`getBlockByNumber transport failed with HTTP ${res.status}`);
  const json = await storageResponseJson(res) as { result?: number; response?: unknown } | null;
  if (json?.result !== 200) throw new Error(`nodeCall getBlockByNumber → ${String(json?.result)}`);
  if (json.response === undefined) throw new Error("getBlockByNumber gave no answer");
  return json.response;
}

interface ConsensusAnchorObservation {
  locator: string;
  contentHash: string;
  anchorTime: number;
}

const objectValue = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

export const parsedObject = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== "string") return objectValue(value);
  try { return objectValue(parseWireJson(value)); } catch { return null; }
};

/**
 * Content hash of a storage payload the indexer can keep, or null. The hash
 * omits the signature envelope, which must still serialize for storage.
 */
function storableContentHash(data: Record<string, unknown>): string | null {
  try {
    if (boundedJson(data) === null) return null;
    return contentHash(data);
  } catch {
    return null;
  }
}

export async function validAgreementForDiscovery(data: Record<string, unknown>, jobId: string, buyer: string): Promise<boolean> {
  try {
    if (data.jobId !== jobId) return false;
    if (data.agreementVersion !== undefined || data.payeeBoundAgreementVersion !== undefined) {
      const parties = Array.isArray(data.parties) ? data.parties : [];
      return parties.some((p) => p && p.role === "buyer" && canonicalDemosAgentClaim(p.primaryClaim) === canonicalDemosAgentClaim(buyer)) &&
        parties.some((p) => p && p.role === "seller" && canonicalDemosAgentClaim(p.primaryClaim) !== null) &&
        await verifiedDiscoveryAgreement(data);
    }
    return isLegacyMvpAgreementDocument(data) && canonicalDemosAgentClaim(data.buyer) === canonicalDemosAgentClaim(buyer) &&
      canonicalDemosAgentClaim(data.seller) !== null && await verifyReferencedArtifactSignature({
        kind: "dacs-3-agreement", raw: data,
      });
  } catch { return false; }
}

/** Exact target/content attribution for a whole-value StorageProgram write. */
export function storageWriteCandidate(value: unknown, parsedEnvelope?: Record<string, unknown> | null,
  settledWrites?: SettledWrites): StorageWriteCandidate | null {
  const tx = objectValue(value);
  if (!tx || tx.status !== "confirmed" || tx.type !== "storageProgram") return null;
  if (!Number.isSafeInteger(tx.blockNumber) || Number(tx.blockNumber) < 0) return null;
  if (typeof tx.hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(tx.hash)) return null;
  if (typeof tx.to !== "string" || !/^stor-[0-9a-f]{40}$/.test(tx.to)) return null;
  const envelope = parsedEnvelope === undefined ? parsedObject(tx.content) : parsedEnvelope;
  if (!envelope || envelope.type !== "storageProgram" || envelope.to !== tx.to) return null;
  if (!Array.isArray(envelope.data) || envelope.data.length !== 2 || envelope.data[0] !== "storageProgram") return null;
  const write = objectValue(envelope.data[1]);
  if (!write || (write.operation !== "CREATE_STORAGE_PROGRAM" && write.operation !== "WRITE_STORAGE")) return null;
  if (write.storageAddress !== tx.to) return null;
  const data = objectValue(write.data);
  const hash = data && storableContentHash(data);
  // Even an unhashable replacement rules out relying on an unread prior copy.
  if (settledWrites && isTipId(tx.id)) {
    settledWrites.record(tx.to, tx.id, data && hash !== null ? storedValueHash(data) : null);
  }
  if (hash === null) return null;
  return {
    locator: tx.to,
    contentHash: hash,
    blockNumber: Number(tx.blockNumber),
    transactionHash: tx.hash.toLowerCase(),
  };
}

interface ConfirmedBlock {
  number: number;
  timestamp: number;
  transactionHashes: Set<string>;
}

async function confirmedBlock(
  blockNumber: number,
  cache: Map<number, Promise<ConfirmedBlock | null>>,
  timeoutMs = 30_000,
): Promise<ConfirmedBlock | null> {
  let pending = cache.get(blockNumber);
  if (!pending) {
    pending = (async () => {
      const block = objectValue(await nodeCall("getBlockByNumber", { blockNumber }, timeoutMs));
      const body = parsedObject(block?.content);
      if (!block || block.status !== "confirmed" || block.number !== blockNumber || !body) return null;
      if (!Number.isSafeInteger(body.timestamp) || Number(body.timestamp) < 0) return null;
      if (!Array.isArray(body.ordered_transactions)) return null;
      const timestamp = Number(body.timestamp) * 1_000;
      if (!Number.isSafeInteger(timestamp)) return null;
      return {
        number: blockNumber,
        timestamp,
        transactionHashes: new Set(body.ordered_transactions
          .filter((hash): hash is string => typeof hash === "string")
          .map((hash) => hash.toLowerCase())),
      };
    })();
    cache.set(blockNumber, pending);
  }
  return pending;
}

async function resolveConsensusAnchors(
  candidates: StorageWriteCandidate[],
  targets: ReadonlyMap<string, string>,
  deadline?: number,
): Promise<ConsensusAnchorObservation[]> {
  const blocks = new Map<number, Promise<ConfirmedBlock | null>>();
  const resolved = new Map<string, ConsensusAnchorObservation>();
  for (const candidate of candidates) {
    if (targets.get(candidate.locator) !== candidate.contentHash) continue;
    if (deadline !== undefined && Date.now() >= deadline) throw new Error("anchor backfill wall-clock budget exhausted");
    const timeoutMs = deadline === undefined ? 30_000 : Math.max(1, deadline - Date.now());
    const block = await confirmedBlock(candidate.blockNumber, blocks, timeoutMs);
    if (!block?.transactionHashes.has(candidate.transactionHash)) continue;
    const key = `${candidate.locator}\n${candidate.contentHash}`;
    const prior = resolved.get(key);
    if (!prior || block.timestamp < prior.anchorTime) {
      resolved.set(key, { locator: candidate.locator, contentHash: candidate.contentHash, anchorTime: block.timestamp });
    }
  }
  return [...resolved.values()];
}

export interface AnchorBackfillResult {
  observations: ConsensusAnchorObservation[];
  txsScanned: number;
  nextCursor?: number;
  complete: boolean;
}

/** Bounded, resumable descending history scan for current bundle content. */
export async function scanConsensusAnchorBackfill(
  targets: ReadonlyMap<string, string>,
  opts: { cursor?: number; maxTxs?: number; budgetMs?: number } = {},
): Promise<AnchorBackfillResult> {
  if (targets.size === 0) return { observations: [], txsScanned: 0, complete: true };
  const maxTxs = Math.max(1, Math.min(5_000, nonNegativeInt(opts.maxTxs, 500)));
  const budgetMs = Math.max(1_000, Math.min(60_000, nonNegativeInt(opts.budgetMs, 10_000)));
  const deadline = Date.now() + budgetMs;
  let cursor: number | "latest" = opts.cursor ?? "latest";
  let nextCursor: number | undefined = opts.cursor;
  let scanned = 0;
  let complete = false;
  const observations: ConsensusAnchorObservation[] = [];
  let pageSize = 100;
  while (scanned < maxTxs && Date.now() < deadline) {
    const requested = Math.min(pageSize, maxTxs - scanned);
    let page: unknown[];
    try {
      ({ rows: page, limit: pageSize } = await transactionPage(cursor, requested, deadline));
      const candidates = page.map((tx) => storageWriteCandidate(tx)).filter((candidate) => candidate !== null);
      observations.push(...await resolveConsensusAnchors(candidates, targets, deadline));
    } catch (error) {
      // Out of time in a later page: keep the pages finished before it. The next run resumes at this one.
      const outOfTime = Date.now() >= deadline || (error instanceof Error && error.name === "TimeoutError");
      if (scanned > 0 && outOfTime) break;
      throw error;
    }
    // Backfill has no independent empty tip. Resume at this cursor next time.
    if (page.length === 0) break;
    const ids = page.map((tx) => objectValue(tx)?.id)
      .filter((id): id is number => Number.isSafeInteger(id) && Number(id) >= 0);
    scanned += page.length;
    if (ids.length === 0) throw new Error("anchor backfill page contained no valid transaction ids");
    const lowest = Math.min(...ids);
    if (lowest <= 1) { complete = true; nextCursor = undefined; break; }
    nextCursor = lowest - 1;
    cursor = nextCursor;
  }
  return { observations, txsScanned: scanned, nextCursor, complete };
}

/** The node's newest transaction: its id, and its block when the node names one. */
export interface ChainTip { id: number; blockNumber: number | null; empty?: true }

const validHash = (value: unknown): string | null =>
  typeof value === "string" && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;

/** The hash and the block the node gives transaction `txId` now, or null when it does not give that transaction. */
export async function readTransactionPlace(txId: number): Promise<{ hash: string | null; blockNumber: unknown } | null> {
  const page = await nodeCall("getTransactions", { start: txId, limit: 1 });
  const row = objectValue(Array.isArray(page) ? page[0] : null);
  return row?.id === txId ? { hash: validHash(row.hash), blockNumber: row.blockNumber } : null;
}

/** Only an explicit empty array can corroborate an empty initial scan. */
export async function readChainTip(): Promise<ChainTip> {
  const { rows: page } = await transactionPage("latest", 1);
  if (!page.length) return { id: 0, blockNumber: null, empty: true };
  const newest = objectValue(page[0]);
  if (!newest || !isTipId(newest.id)) throw new Error("node returned no valid transaction tip");
  return { id: newest.id, blockNumber: isTipId(newest.blockNumber) ? newest.blockNumber : null };
}

/**
 * Scan recent transactions for DACS artifacts: page the node's tx history
 * (descending ids), deep-walk each tx for storage addresses, then read +
 * classify each unique address by its program name. Only final transactions
 * are taken (see `settledTip`); the newest ones wait until they are deep enough or the newest id has been observed unchanged long enough.
 */
export async function scanChain(
  _demos: unknown,
  opts: {
    maxTxs?: number;
    sinceTxId?: number;
    /** An independent empty newest-page read, with no known history to contradict it. */
    emptyTip?: boolean;
    retryLocators?: string[];
    knownPrograms?: ReadonlyMap<string, string | null>;
    /** Rig Listing CREATEs whose blocks earlier runs read; ignored outside rig mode. */
    checkedRigCreates?: RigCreateChecks;
    /** The stored first sighting of the newest transaction id (`ScanState.tipObservation`). */
    tipObservation?: unknown;
    /** Local time in milliseconds at which the newest transaction id is observed; defaults to the clock. */
    now?: number;
  } = {},
): Promise<ScannedArtifacts> {
  // Incremental: walk latest → sinceTxId (exclusive) and stop. First run
  // (no cursor) backfills the whole history up to maxTxs.
  const maxTxs = nonNegativeInt(opts.maxTxs, 50_000);
  const since = nonNegativeInt(opts.sinceTxId, 0);
  const addresses = new Set<string>();
  for (const locator of opts.retryLocators ?? []) if (/^stor-[0-9a-f]{40}$/.test(locator)) addresses.add(locator);
  const writeCandidates: StorageWriteCandidate[] = [];
  const settledWrites = new SettledWrites();
  const rig = directoryRig();
  const rigCreateCandidates: RigCreateCheck[] = [];
  const rigListingCreates: Record<string, string> = Object.create(null);
  const settledTransactions: Array<{ id: number; blockNumber?: unknown; hash?: unknown }> = [];
  const revocationCreates = new Map<string, { listingHash: string; marker: Record<string, unknown> }>();
  let scanned = 0;
  let highestTxId = since;
  let complete = false;
  let observedTip: number | null = null;
  let scanError: string | undefined;
  const rule = finalityRule();
  let tipObservation: TipObservation | null = null;
  // Numeric working bound stays separate from nullable observed diagnostics.
  let settled = Math.max(0, since - rule.depth);

  let cursor: number | "latest" = "latest";
  let pageSize = 100;
  // After a reply that was too large, the size doubles again once `growAfter` pages in a row fit.
  // A grown size that does not hold for that many pages doubles the wait; one that holds resets it.
  let growAfter = 2;
  let fits = 0;
  let grown = false;
  type Transaction = Record<string, unknown> & { id: number };
  const head: Transaction[] = [];
  let unchangedMs = 0;
  while (scanned < maxTxs) {
    let page: unknown[];
    try {
      const requested = pageSize;
      ({ rows: page, limit: pageSize } = await transactionPage(cursor, requested));
      if (pageSize < requested) {
        if (grown) growAfter = Math.min(64, growAfter * 2);
        fits = 0;
        grown = false;
      }
    } catch (error) {
      scanError = error instanceof Error ? error.message : String(error);
      break;
    }
    if (page.length === 0) {
      if (cursor === "latest" && since === 0 && opts.emptyTip) {
        observedTip = 0;
        complete = true;
        break;
      }
      scanError = `the node answered an empty page of transactions from ${cursor}, before the start of the scan`;
      break;
    }
    // Use the same validated rows for finality, work admission and pagination.
    let transactions = page.filter((row): row is Transaction =>
      isTipId(objectValue(row)?.id));
    const ids = transactions.map((tx) => tx.id);
    if (ids.length === 0) {
      scanError = "transaction page contained no valid ids; the newest transaction id is not a non-negative safe integer";
      break;
    }
    const lowest = Math.min(...ids);
    if (cursor !== "latest" && lowest > cursor) {
      scanError = "transaction page did not advance";
      break;
    }
    if (cursor === "latest") {
      observedTip = Math.max(...ids);
      const seen = observeTip(opts.tipObservation, observedTip, opts.now);
      tipObservation = seen.observation;
      unchangedMs = seen.unchangedMs;
    }
    if (observedTip !== null && (cursor === "latest" || head.length)) {
      // A quiet tip needs its contiguous depth window even if that window
      // now spans several small replies. Keep only the head until it fits.
      if (pageSize < MAX_FINALITY_WINDOW && rule.depth < MAX_FINALITY_WINDOW &&
          unchangedMs >= rule.seconds * 1_000 && lowest > Math.max(1, observedTip - rule.depth)) {
        head.push(...transactions);
        cursor = lowest - 1;
        continue;
      }
      if (head.length) transactions = head.splice(0).concat(transactions);
      settled = settledTip(transactions, observedTip, rule, unchangedMs) ?? since;
    }
    // Only final txs beyond the cursor are new work.
    const fresh = transactions.filter((tx) => tx.id > since && tx.id <= settled);
    const freshIds = fresh.map((tx) => tx.id);
    highestTxId = Math.max(highestTxId, ...(freshIds.length ? freshIds : [highestTxId]));
    scanned += fresh.length;
    for (const tx of fresh) {
      settledTransactions.push({ id: tx.id, blockNumber: tx.blockNumber, hash: tx.hash });
      const inTx = new Set<string>(); collectNativeStorageAddresses(tx, inTx);
      for (const address of inTx) addresses.add(address);
      const transaction = objectValue(tx);
      const envelope = transaction?.status === "confirmed" && transaction.type === "storageProgram" ? parsedObject(transaction.content) : null;
      const candidate = storageWriteCandidate(tx, envelope, settledWrites);
      if (candidate) {
        writeCandidates.push(candidate);
        if (rig && envelope) {
          const proof = listingCreateProof(rig, candidate.locator, envelope);
          if (proof) {
            rigCreateCandidates.push({
              txId: tx.id,
              locator: candidate.locator,
              blockNumber: candidate.blockNumber,
              transactionHash: candidate.transactionHash,
              proof,
            });
          }
        }
      }
      const unread = unreadRevocationCreate(tx, envelope);
      if (unread && !revocationCreates.has(unread.locator)) revocationCreates.set(unread.locator, unread);
    }
    if (lowest <= since + 1 || lowest <= 1) {
      complete = true;
      break;
    }
    cursor = lowest - 1;
    // Pages held back in `head` do not count, so the size never grows inside the finality window.
    if (++fits >= growAfter) {
      if (grown) growAfter = 2;
      grown = pageSize < 100;
      pageSize = Math.min(100, pageSize * 2);
      fits = 0;
    }
  }

  let rigCreatesCheckedThrough: number | undefined;
  const rigCreatesOwed: RigCreateCheck[] = [];
  const rigBlocks = new Map<number, FinalityConfirmedBlock | null>();
  // A walk that did not reach its start has not seen the oldest CREATEs, so it checks none.
  if (rig && complete) {
    const checkedThrough = nonNegativeInt(opts.checkedRigCreates?.throughTxId, 0);
    const isNew = (entry: RigCreateCheck) => entry.txId > checkedThrough;
    // The same fingerprint was already found in its block, so that block is not read again.
    const included = rigCreateCandidates.filter((entry) =>
      !isNew(entry) && opts.checkedRigCreates?.creates?.[entry.locator] === entry.proof);
    // Give each omission a second look next pass. After that, rotate at
    // most 32 per pass so persistent omissions cannot consume all 256 reads.
    const waiting = opts.checkedRigCreates?.owed ?? [];
    const retries = waiting.filter(entry => entry.retry);
    const owed = [...retries.splice(0, 32), ...waiting.filter(entry => !entry.retry)];
    const looks = [...owed, ...rigCreateCandidates.filter(isNew).sort((left, right) => left.txId - right.txId)];
    for (const entry of retries) rigCreatesOwed.push(entry);
    for (const [index, entry] of looks.entries()) {
      if (!rigBlocks.has(entry.blockNumber)) {
        if (rigBlocks.size >= MAX_RIG_CREATE_BLOCK_READS) {
          scanError = `rig listing CREATE block verification exceeded ${MAX_RIG_CREATE_BLOCK_READS} block reads`;
        } else {
          try {
            const rawBlock = await readBlock(entry.blockNumber);
            if (rawBlock === null) throw new Error(`the node has no block ${entry.blockNumber}`);
            rigBlocks.set(entry.blockNumber, parseConfirmedBlock(rawBlock, entry.blockNumber));
          } catch (error) {
            // An older omission is already held. A transient failure must
            // not keep the rest of the retry queue from ever getting a turn.
            if (entry.retry) {
              rigBlocks.set(entry.blockNumber, null);
              rigCreatesOwed.push(entry);
              continue;
            }
            scanError = `rig listing CREATE block ${entry.blockNumber} could not be read: ${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        }
        if (scanError) {
          complete = false;
          highestTxId = isNew(entry) ? Math.max(since, Math.min(highestTxId, entry.txId - 1)) : checkedThrough;
          rigCreatesCheckedThrough = highestTxId;
          rigCreatesOwed.unshift(...owed.slice(index));
          // The run publishes nothing, so it does not read the storage programs it found.
          addresses.clear();
          break;
        }
      }
      if (confirmedBlockIncludes(rigBlocks.get(entry.blockNumber) ?? null, entry.transactionHash)) {
        included.push(entry);
        if (!isNew(entry)) addresses.add(entry.locator);
      } else {
        rigCreatesOwed.push(isNew(entry) ? entry : { ...entry, retry: true });
      }
    }
    // The oldest included CREATE for an address wins, as in the newest-first walk.
    included.sort((left, right) => left.txId - right.txId);
    for (const entry of included) rigListingCreates[entry.locator] ??= entry.proof;
  }
  let positionBlock: PositionBlock | undefined;
  for (const tx of settledTransactions) {
    if (tx.id > highestTxId || tx.id <= (positionBlock?.txId ?? -1)) continue;
    const number = isTipId(tx.blockNumber) ? tx.blockNumber : null;
    const transactionHash = validHash(tx.hash);
    const block = number === null ? null : rigBlocks.get(number) ?? null;
    positionBlock = { txId: tx.id, transactionHash, number,
      hash: transactionHash && confirmedBlockIncludes(block, transactionHash) ? block?.hash : undefined };
  }

  const listings = new Map<string, string>();
  const programs = new Map<string, string | null>(opts.knownPrograms);
  const revocations = new Map<string, Set<string>>();
  const unreadRevocationMarkers = new Map<string, Array<{ locator: string; marker: Record<string, unknown> }>>();
  const bundleBindings = new Map<string, BundleBinding[]>();
  const bundleBindingOverflow = new Set<string>();
  const observations: ScannedArtifacts["observations"] = [];
  const failures: ScannedArtifacts["failures"] = [];
  const namesByLocator = new Map<string, string>();
  let omittedBindings = 0;
  const bundleOwners = new Map<string, { jobId: string; address: string; owner: string }>(); // owner + jobId → buyer bundle
  const sellerCopies = new Map<string, Array<{ address: string; owner: string }>>(); // preserve competing candidates
  const addSellerCopy = (jobId: string, address: string, owner: string) => {
    const copies = sellerCopies.get(jobId) ?? [];
    if (!copies.some((copy) => copy.address === address)) copies.push({ address, owner });
    sellerCopies.set(jobId, copies);
  };

  for (const address of addresses) {
    const read = await readStorage(address);
    // A read that succeeds without a marker where a confirmed CREATE carried one has not
    // settled that marker: it is unresolved, like a failed read.
    const carriedUnresolved = revocationCreates.has(address) && Boolean(read?.success) && !isListingRevocationCandidate(read?.data);
    if (!read?.success || !read.programName || !read.owner || carriedUnresolved) {
      failures.push({
        locator: address,
        kind: "unknown",
        code: carriedUnresolved ? "STORAGE_WITHDRAWAL_MARKER_ABSENT" : read?.failureCode ?? "STORAGE_INVALID_RESPONSE",
        message: carriedUnresolved
          ? "storage program read returned no withdrawal marker where its confirmed CREATE carried one"
          : "storage program could not be read under the public indexer policy",
      });
      // Keep the value its CREATE carried, so the reindex can queue the anchor under its
      // sender and hold that seller's Listing until a read settles the marker (RB-6).
      const create = revocationCreates.get(address);
      if (create) {
        const entries = unreadRevocationMarkers.get(create.listingHash) ?? [];
        entries.push({ locator: address, marker: create.marker });
        unreadRevocationMarkers.set(create.listingHash, entries);
      }
      continue;
    }
    const name = read.programName;
    namesByLocator.set(address, name);
    const data = read.data as Record<string, unknown> | undefined;
    const currentListing = data?.dacsVersion === "1" && typeof data.listingId === "string" && typeof data.listingVersion === "number";
    const currentBundle = (data?.bundleVersion === "1" || data?.faultBundleVersion === "1") &&
      typeof data.jobId === "string" && Array.isArray(data.parties);
    const profile = currentListing || currentBundle ? "dacs-v0.1" : "legacy-sdk-v0.1";
    const dataHash = data ? storableContentHash(data) : undefined;
    if (dataHash === null || read.admissionRefusal !== undefined) {
      // No canonical form, or the received bytes failed raw admission, so no DACS signature can
      // cover it: unclassified storage. Only bounded rejection metadata is kept, never the payload.
      observations.push({ locator: address, kind: "other", profile, owner: read.owner, observedAt: Date.now(), rejected: true });
      failures.push({
        locator: address, kind: "other", code: "ARTIFACT_REJECTED",
        message: read.admissionRefusal === undefined
          ? "storage artifact has no canonical JSON form"
          : `storage reply refused by raw JSON admission: ${read.admissionRefusal}`,
      });
      continue;
    }
    // Duplicate owner/name programs are indeterminate, including across scan windows.
    const programKey = programBindingKey(read.owner, name);
    const knownProgram = programs.get(programKey);
    programs.set(programKey, knownProgram === undefined || knownProgram === address ? address : null);
    let artifactKind = "other";
    const verifiedBundleBinding = data?.bindingVersion === "1"
      ? await verifyBundleBinding(data)
      : null;
    if (data?.bindingVersion === "1" && !verifiedBundleBinding) omittedBindings++;
    if (verifiedBundleBinding) {
      artifactKind = "bundle-binding";
      const values = bundleBindings.get(verifiedBundleBinding.jobId) ?? [];
      values.push(verifiedBundleBinding);
      bundleBindings.set(verifiedBundleBinding.jobId, values);
    } else if (isListingRevocationCandidate(data)) {
      artifactKind = "listing-revocation";
      addRevocationCandidate(revocations, String(data!.listingContentHash).toLowerCase(), address);
    } else if (name.startsWith("dacs1:listing:") || name.startsWith("dacs1-") || currentListing) {
      artifactKind = "listing";
      listings.set(address, read.owner);
    } else if (currentBundle) {
      artifactKind = "bundle";
      const jobId = data!.jobId as string;
      const role = data!.anchoredByRole;
      if (role === "seller") addSellerCopy(jobId, address, read.owner);
      else bundleOwners.set(discoveredDealKey(read.owner, jobId), { jobId, address, owner: read.owner });
    } else if (name.startsWith("dacs5:bundle:seller:")) {
      artifactKind = "bundle";
      addSellerCopy(name.slice("dacs5:bundle:seller:".length), address, read.owner);
    } else if (name.startsWith("dacs5:bundle:")) {
      artifactKind = "bundle";
      const jobId = name.slice("dacs5:bundle:".length);
      bundleOwners.set(discoveredDealKey(read.owner, jobId), { jobId, address, owner: read.owner });
    }
    observations.push({ locator: address, kind: artifactKind, profile, owner: read.owner,
      contentHash: dataHash, observedAt: Date.now(), data });
  }

  const targets = new Map(observations
    .filter((observation): observation is typeof observation & { contentHash: string } =>
      observation.kind === "bundle" && typeof observation.contentHash === "string")
    .map((observation) => [observation.locator, observation.contentHash]));
  try {
    const anchors = await resolveConsensusAnchors(writeCandidates, targets);
    const byLocator = new Map(anchors.map((anchor) => [anchor.locator, anchor.anchorTime]));
    for (const observation of observations) observation.anchorTime = byLocator.get(observation.locator);
  } catch {
    // Consensus attribution is optional metadata. A block RPC failure must
    // retain the honest finalisedAt fallback and will be retried by backfill.
  }

  // Attribute each discovered deal to its seller via the buyer-anchored agreement.
  const deals = new Map<string, RegisteredDeal & { sellerFromAgreement?: string }>();
  for (const [dealKey, { jobId, ...bundle }] of bundleOwners) {
    const bundleName = namesByLocator.get(bundle.address);
    if (bundleName && programs.get(programBindingKey(bundle.owner, bundleName)) === null) continue;
    const agreementAddress = programs.get(programBindingKey(bundle.owner, `dacs3:agreement:${jobId}`));
    const agreement = agreementAddress ? await readStorage(agreementAddress) : null;
    const agreementData = agreement?.success && agreement.owner && agreement.programName === `dacs3:agreement:${jobId}` &&
      programBindingKey(agreement.owner, agreement.programName) === programBindingKey(bundle.owner, agreement.programName) &&
      agreement.data && storableContentHash(agreement.data) !== null &&
      await validAgreementForDiscovery(agreement.data, jobId, didOf(bundle.owner)) ? agreement.data : undefined;
    const agreementParties = Array.isArray(agreementData?.parties) ? agreementData.parties as Array<Record<string, unknown>> : [];
    const sellerClaim = agreementData?.agreementVersion !== undefined || agreementData?.payeeBoundAgreementVersion !== undefined
      ? agreementParties.find((party) => party?.role === "seller" && typeof party.primaryClaim === "string")?.primaryClaim as string | undefined
      : typeof agreementData?.seller === "string" ? agreementData.seller : undefined;
    const sellerFromAgreement = sellerClaim ? canonicalDemosAgentClaim(sellerClaim) ?? undefined : undefined;
    // A seller copy is attached only to a deal whose seller is attributed, and only when that seller owns it.
    const sellerCopy = sellerFromAgreement
      ? (sellerCopies.get(jobId) ?? []).find((copy) => didOf(copy.owner) === sellerFromAgreement)
      : undefined;
    const seller = sellerFromAgreement;
    const rail = agreementRail(agreementData) ??
      ((agreementData?.price as { rail?: string } | undefined)?.rail) ??
      (((agreementData?.terms as Record<string, unknown> | undefined)?.price as { rail?: string } | undefined)?.rail) ?? "unknown";
    deals.set(dealKey, {
      jobId,
      rail,
      buyerBundleRef: bundle.address,
      sellerBundleRef: sellerCopy?.address,
      owners: { buyer: didOf(bundle.owner), seller: seller ?? "" },
      sellerFromAgreement: seller,
    });
  }

  // Hash, group and sort once per job after collection. Rebuilding the growing
  // catalog per publication makes a same-job scan quadratic in its record count.
  for (const [jobId, values] of bundleBindings) {
    const catalog = catalogBundleBindings(values);
    bundleBindings.set(jobId, catalog.bindings);
    for (const key of catalog.overflowKeys) bundleBindingOverflow.add(key);
  }

  // Transactions are walked newest first; candidates queue in chain order.
  return { listings, settledWrites, deals, programs, positionBlock, ...(rig && { rigListingCreates, rigCreatesCheckedThrough, rigCreatesOwed }),
    revocations: new Map([...revocations].map(([hash, candidates]) => [hash, [...candidates].reverse()])),
    unreadRevocationMarkers, bundleBindings, bundleBindingOverflow, omittedBindings,
    txsScanned: scanned, highestTxId, complete, chainTip: observedTip, observedTip, tipObservation, observations, failures, scanError };
}
