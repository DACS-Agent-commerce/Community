import { boundedJson } from "./artifactLimits.js";
import { createHash } from "node:crypto";
import { contentHash } from "./canonical.js";
import { canonicalDemosAgentClaim } from "./claimRef.js";
import {
  demosPrimaryClaimKey,
  resolvePrimaryClaimKey,
  resolveDemosPrimaryClaimKey,
  sameResolvedPrimaryClaim,
  verifyResolvedPrimaryClaimSignature,
  type ResolvePrimaryClaimKey,
  type ResolvedPrimaryClaimKey,
} from "./primaryClaimKey.js";
import { canonicalSignatureBytes } from "./signatureValue.js";
import type { BundleBinding } from "./types.js";

const BINDING_DOMAIN = "dacs-bundle-binding:v1:";
const NATIVE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const LOGICAL_ADDRESS = /^stor-[0-9a-f]{64}$/;
const HASH = /^[0-9a-f]{64}$/;
const ROLES = new Set(["buyer", "seller", "orchestrator"]);

export const MAX_BUNDLE_BINDING_CANDIDATES_PER_SIGNER = 8;
export const MAX_BUNDLE_BINDINGS_PER_JOB_ROLE = 32;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/** DACS-5 §10.4.2 logical address, derived without any Demos write inputs. */
export function logicalBundleAddress(jobId: string, role: BundleBinding["role"]): string {
  return `stor-${createHash("sha256").update(`${jobId}-bundle-${role}`, "utf8").digest("hex")}`;
}

export function bundleBindingRoleKey(jobId: string, role: BundleBinding["role"]): string {
  return `${jobId}\n${role}`;
}

/** Discovery is bounded per authenticated signer, so one signer's bindings never use another's budget (BB-6). */
export function bundleBindingOverflowKey(jobId: string, role: BundleBinding["role"], signer: string): string {
  return `${bundleBindingRoleKey(jobId, role)}\n${canonicalDemosAgentClaim(signer) ?? signer}`;
}

/** The whole value, signature envelope included, must serialize within the bound. */
function withinBindingLimit(raw: Record<string, unknown>): boolean {
  return boundedJson(raw, 16_384) !== null;
}

/**
 * Structural ingress. Unknown top-level members remain in the
 * signed scope so a newer-minor field can never be silently stripped.
 * Total over untrusted parsed JSON: anything that fails verification is null.
 */
function parseBinding(value: unknown): BundleBinding | null {
  const raw = record(value);
  const signature = record(raw?.signature);
  if (
    !raw || !withinBindingLimit(raw) ||
    raw.bindingVersion !== "1" || typeof raw.jobId !== "string" ||
    raw.jobId.length < 1 || raw.jobId.length > 160 ||
    typeof raw.role !== "string" || !ROLES.has(raw.role) ||
    typeof raw.logicalAddress !== "string" || !LOGICAL_ADDRESS.test(raw.logicalAddress) ||
    typeof raw.nativeAddress !== "string" || !NATIVE_ADDRESS.test(raw.nativeAddress) ||
    typeof raw.bundleContentHash !== "string" || !HASH.test(raw.bundleContentHash) ||
    (raw.anchorTx !== undefined && (typeof raw.anchorTx !== "string" || raw.anchorTx.length > 256)) ||
    typeof raw.signer !== "string" || !signature || signature.algorithm !== "ed25519" ||
    typeof signature.signer !== "string" || typeof signature.value !== "string"
  ) return null;

  return raw as BundleBinding;
}

function authenticateBinding(
  raw: BundleBinding, signer: ResolvedPrimaryClaimKey | null, signatureSigner: ResolvedPrimaryClaimKey | null,
): BundleBinding | null {
  const { signature } = raw;
  if (!signer || !signatureSigner || !sameResolvedPrimaryClaim(signer, signatureSigner)) return null;
  const sig = canonicalSignatureBytes(signature.value);
  if (!sig) return null;

  const scope: Record<string, unknown> = { ...raw };
  delete scope.signature;
  let hash: string;
  try {
    hash = contentHash(scope);
  } catch {
    // No canonical form (e.g. JSON 1e400 or excessive nesting), so no signature can cover it.
    return null;
  }
  const verified = verifyResolvedPrimaryClaimSignature(
    Buffer.from(BINDING_DOMAIN + hash, "utf8"),
    sig,
    signer,
  );
  return verified ? { ...raw, signature: {
    algorithm: signature.algorithm, signer: signature.signer, value: signature.value,
  } } as BundleBinding : null;
}

/** The catalog uses only intrinsic Demos keys, so a synchronous save can finish BB-4 before returning. */
export function verifyDemosBundleBinding(value: unknown): BundleBinding | null {
  const raw = parseBinding(value);
  if (!raw) return null;
  return authenticateBinding(raw, demosPrimaryClaimKey(raw.signer, raw.signature.algorithm),
    demosPrimaryClaimKey(raw.signature.signer, raw.signature.algorithm));
}

export async function verifyBundleBinding(
  value: unknown,
  resolveKey: ResolvePrimaryClaimKey = resolveDemosPrimaryClaimKey,
): Promise<BundleBinding | null> {
  const raw = parseBinding(value);
  if (!raw) return null;
  const { signature } = raw;
  return authenticateBinding(raw, await resolvePrimaryClaimKey(raw.signer, signature.algorithm, resolveKey),
    await resolvePrimaryClaimKey(signature.signer, signature.algorithm, resolveKey));
}

const bindingOrder = (left: BundleBinding, right: BundleBinding): number =>
  left.signer.localeCompare(right.signer) ||
  left.bundleContentHash.localeCompare(right.bundleContentHash) ||
  left.nativeAddress.localeCompare(right.nativeAddress) ||
  contentHash(left).localeCompare(contentHash(right));

/** Unique bindings grouped per signer of each jobId and role, in a deterministic order. */
function bindingsBySigner(bindings: Iterable<BundleBinding>): Array<[string, BundleBinding[]]> {
  const unique = new Map<string, BundleBinding>();
  for (const binding of bindings) unique.set(contentHash(binding), binding);
  const byRole = new Map<string, BundleBinding[]>();
  for (const binding of unique.values()) {
    const key = bundleBindingOverflowKey(binding.jobId, binding.role, binding.signer);
    const values = byRole.get(key) ?? [];
    values.push(binding);
    byRole.set(key, values);
  }
  return [...byRole].sort(([a], [b]) => a.localeCompare(b)).map(([key, values]) => [key, values.sort(bindingOrder)]);
}

/**
 * Deterministic work ceiling per signer of each jobId and role, for the
 * Directory's own BB-6 resolution. Overflow is sticky in ScanState and must
 * make that signer's side indeterminate; truncation can never manufacture
 * absence. The catalog itself never truncates (catalogBundleBindings).
 */
export function boundedBundleBindings(
  bindings: Iterable<BundleBinding>,
  limit = MAX_BUNDLE_BINDINGS_PER_JOB_ROLE,
): { bindings: BundleBinding[]; overflowKeys: string[] } {
  const kept: BundleBinding[] = [];
  const overflowKeys: string[] = [];
  for (const [key, values] of bindingsBySigner(bindings)) {
    kept.push(...values.slice(0, limit));
    if (values.length > limit) overflowKeys.push(key);
  }
  return { bindings: kept, overflowKeys };
}

/**
 * The catalog's copy of the BB-4-valid bindings. DACS-1 §6.3.6 requires a
 * carrying catalog to serve every such record whoever authored it, so all of
 * them are kept; the per-signer ceiling is only reported, as the sticky
 * overflow that bounds the Directory's own BB-6 work.
 */
export function catalogBundleBindings(
  bindings: Iterable<BundleBinding>,
  limit = MAX_BUNDLE_BINDINGS_PER_JOB_ROLE,
): { bindings: BundleBinding[]; overflowKeys: string[] } {
  const grouped = bindingsBySigner(bindings);
  return {
    bindings: grouped.flatMap(([, values]) => values),
    overflowKeys: grouped.filter(([, values]) => values.length > limit).map(([key]) => key),
  };
}

export interface InspectedBundle<T> {
  value: T;
  bundleContentHash: string;
  /** True when every declared buyer/seller/distinct-orchestrator signed. */
  fullSignatureStanding: boolean;
}

export type BundleSideResolution<T> =
  | { disposition: "present"; binding: BundleBinding; inspected: InspectedBundle<T> }
  | { disposition: "indeterminate"; reason: string };

/**
 * BB-5/BB-6 selection for a reputation derivation, where the authenticated
 * role holder is already known and outsider signers must be pruned pre-fetch.
 */
export async function resolveBundleSide<T>(options: {
  jobId: string;
  role: BundleBinding["role"];
  expectedSigner: string;
  bindings: readonly BundleBinding[];
  overflow?: boolean;
  inspect: (binding: BundleBinding) => Promise<InspectedBundle<T> | null>;
  budget?: number;
}): Promise<BundleSideResolution<T>> {
  const expectedSigner = canonicalDemosAgentClaim(options.expectedSigner);
  if (!expectedSigner) return { disposition: "indeterminate", reason: "role holder is not a supported canonical claim" };
  if (options.overflow) return { disposition: "indeterminate", reason: "bundle-binding discovery cap exhausted" };
  const logicalAddress = logicalBundleAddress(options.jobId, options.role);
  const candidates = options.bindings.filter((binding) =>
    binding.jobId === options.jobId && binding.role === options.role &&
    binding.logicalAddress === logicalAddress &&
    canonicalDemosAgentClaim(binding.signer) === expectedSigner,
  ).sort(bindingOrder);
  if (candidates.length === 0) {
    return { disposition: "indeterminate", reason: "no verified BundleBinding for role" };
  }

  const budget = options.budget ?? MAX_BUNDLE_BINDING_CANDIDATES_PER_SIGNER;
  const distinctNative = new Set(candidates.map((binding) => binding.nativeAddress));
  if (distinctNative.size > budget) {
    return { disposition: "indeterminate", reason: "BB-6 per-signer fetch budget exhausted" };
  }

  const accepted: Array<{ binding: BundleBinding; inspected: InspectedBundle<T> }> = [];
  for (const binding of candidates) {
    const inspected = await options.inspect(binding);
    if (inspected?.bundleContentHash === binding.bundleContentHash) {
      accepted.push({ binding, inspected });
    }
  }
  if (accepted.length === 0) {
    return { disposition: "indeterminate", reason: "every BundleBinding failed BB-5 post-fetch checks" };
  }

  // Canonically equal copies collapse. Prefer a fully-signed representative
  // inside a group, then apply the full-over-lesser standing ladder to groups.
  const groups = new Map<string, typeof accepted>();
  for (const candidate of accepted) {
    const values = groups.get(candidate.inspected.bundleContentHash) ?? [];
    values.push(candidate);
    groups.set(candidate.inspected.bundleContentHash, values);
  }
  const representatives = [...groups.values()].map((values) =>
    values.find((candidate) => candidate.inspected.fullSignatureStanding) ?? values[0]);
  if (representatives.length === 1) {
    return { disposition: "present", ...representatives[0] };
  }
  const full = representatives.filter((candidate) => candidate.inspected.fullSignatureStanding);
  if (full.length === 1) return { disposition: "present", ...full[0] };
  return { disposition: "indeterminate", reason: "authorized equal-standing bundle copies diverge" };
}
