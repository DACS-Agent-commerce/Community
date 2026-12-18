import { ed25519Verify, publicKeyFromRaw } from "@kynesyslabs/dacs/crypto";
import { verifyBundleCore, type BundleVerification } from "../../vendor/dacs-sdk/dist/agent/verifyBundleCore.js";
import { hasRequiredBundleSignatures, refsPassStrictPolicy, type ResolvedArtifact } from "../catalog/bundlePolicy.js";
import { usesCurrentBundleProfile } from "../catalog/bundleProfile.js";
import { buildCurrentEvidenceGraph } from "../catalog/evidenceGraph.js";
import { legacySessionAnchorName } from "../catalog/legacySessionAnchorName.js";
import { listingNetworkPin } from "../catalog/rig.js";
import { fetchArtifact, fetchDealListing } from "./verify-deal-requests.js";

const keyFromDid = (did: string): Uint8Array | null => {
  const hex = did.match(/(?:^|:)(?:0x)?([0-9a-fA-F]{64})$/)?.[1];
  return hex ? Uint8Array.from(Buffer.from(hex, "hex")) : null;
};

const anchorName: Record<string, (jobId: string) => string> = {
  "dacs-3-agreement": legacySessionAnchorName.agreement,
  "dacs-4-evidence": legacySessionAnchorName.evidence,
  "dacs-2-verifyresult": legacySessionAnchorName.vet,
};

export type BrowserVerification = Pick<BundleVerification, "ok" | "reason" | "signatures" | "refs"> & {
  bundle?: { jobId: string; anchoredByRole?: unknown; parties: { role: string; primaryClaim: string }[] };
};

async function currentRigEvidence(bundleRef: string, raw: Record<string, unknown>): Promise<BrowserVerification> {
  const parties = Array.isArray(raw.parties) ? raw.parties : [];
  const seller = parties.find(p => p?.role === "seller")?.primaryClaim;
  const graph = await buildCurrentEvidenceGraph(bundleRef, {
    read: async at => at === bundleRef ? raw : fetchArtifact(`ref=${encodeURIComponent(at)}`),
    resolveListing: async ({ listingId, version, contentHash }) => {
      if (typeof seller !== "string" || typeof listingId !== "string" ||
          !Number.isSafeInteger(version) || typeof contentHash !== "string") return null;
      return fetchDealListing({ seller, listingId, version: String(version), contentHash });
    },
  });
  // A structurally authenticated graph alone never establishes commitment finality.
  if (!graph.ok || !graph.signaturesVerified || !graph.refsVerified) {
    throw new Error(graph.reason ?? "The deal evidence could not be verified.");
  }
  return {
    ok: true,
    bundle: { jobId: String(raw.jobId), anchoredByRole: raw.anchoredByRole, parties },
    signatures: (raw.signatures as { party: string }[]).map(({ party }) => ({ party, verdict: "valid" })),
    refs: graph.artifacts.map(({ kind, locator }) => ({
      kind: kind === "listing" ? "dacs-1-listing" : kind, id: locator, verdict: "ok",
    })),
  };
}

/** The caller additionally binds the verified parties and role to the registered copy address. */
export async function verifyDealEvidence(bundleRef: string, buyerOwner: string) {
  const rawBundle = await fetchArtifact(`ref=${encodeURIComponent(bundleRef)}`);
  if (listingNetworkPin() && rawBundle && usesCurrentBundleProfile(rawBundle)) {
    const verification = await currentRigEvidence(bundleRef, rawBundle);
    return { verification, signaturesOk: true, refsOk: true };
  }

  const resolvedArtifacts: ResolvedArtifact[] = [];
  const verification = await verifyBundleCore(bundleRef, {
    readArtifact: async (ref) => {
      if (ref === bundleRef) return rawBundle;
      const listing = await fetchDealListing({ ref });
      if (listing) resolvedArtifacts.push({ kind: "dacs-1-listing", ...listing });
      return listing?.raw ?? null;
    },
    resolveRef: async (kind, jobId) => {
      const name = anchorName[kind]?.(jobId);
      if (!name) return null;
      const raw = await fetchArtifact(
        `owner=${encodeURIComponent(buyerOwner)}&name=${encodeURIComponent(name)}`,
      );
      if (raw) resolvedArtifacts.push({ kind, raw });
      return raw;
    },
    resolvePublicKey: async (did) => keyFromDid(did),
    verify: async (b, s, p) => ed25519Verify(b, s, publicKeyFromRaw(p)),
  });
  const signaturesOk = hasRequiredBundleSignatures(verification, rawBundle);
  const refsOk = signaturesOk && await refsPassStrictPolicy(verification, resolvedArtifacts);
  return { verification, signaturesOk, refsOk };
}
