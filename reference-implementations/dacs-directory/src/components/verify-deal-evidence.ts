import { ed25519Verify, publicKeyFromRaw } from "@kynesyslabs/dacs/crypto";
import { verifyBundleCore, type BundleVerification } from "../../vendor/dacs-sdk/dist/agent/verifyBundleCore.js";
import { bundleMatchesRegisteredAnchor, hasRequiredBundleSignatures, registeredAnchorRole, refsPassStrictPolicy, type ResolvedArtifact } from "../catalog/bundlePolicy.js";
import { usesCurrentBundleProfile } from "../catalog/bundleProfile.js";
import { buildCurrentEvidenceGraph } from "../catalog/evidenceGraph.js";
import { legacySessionAnchorName } from "../catalog/legacySessionAnchorName.js";
import { listingNetworkPin } from "../catalog/rig.js";
import { fetchArtifact, fetchDealListing, registeredBundleRefs } from "./verify-deal-requests.js";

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

export type DealVerdict = BrowserVerification & { verdict: "strict-pass" | "limited" | "fail" };

/** Check the signed parties and the registered address before presenting a verdict. */
export async function verifyDeal(bundleRef: string, buyerOwner: string, expectedSeller?: string): Promise<DealVerdict> {
  const { verification, signaturesOk, refsOk } = await verifyDealEvidence(bundleRef, buyerOwner);
  const buyer = verification.bundle?.parties.find((p) => p.role === "buyer")?.primaryClaim;
  const seller = verification.bundle?.parties.find((p) => p.role === "seller")?.primaryClaim;
  const registered = verification.bundle?.jobId
    ? await registeredBundleRefs(verification.bundle.jobId, bundleRef) : null;
  const anchorBindingAvailable = registeredAnchorRole(
    bundleRef,
    registered?.buyerBundleRef,
    registered?.sellerBundleRef,
  ) !== null;
  const owners = registered?.owners && typeof registered.owners === "object" &&
    !Array.isArray(registered.owners) ? registered.owners as Record<string, unknown> : null;
  const registeredPartiesMatch = typeof owners?.buyer === "string" && typeof owners.seller === "string" &&
    buyer === owners.buyer && seller === owners.seller;
  const expectedPartiesMatch = buyer === buyerOwner && (!expectedSeller || seller === expectedSeller) &&
    (!anchorBindingAvailable || registeredPartiesMatch);
  const anchorRoleMatches = bundleMatchesRegisteredAnchor(
    verification.bundle,
    bundleRef,
    registered?.buyerBundleRef,
    registered?.sellerBundleRef,
  );
  const internallyConsistent = verification.ok && expectedPartiesMatch && signaturesOk && refsOk;
  const ok = internallyConsistent && anchorRoleMatches;
  return {
    ...verification,
    ok,
    verdict: ok ? "strict-pass" : internallyConsistent && !anchorBindingAvailable ? "limited" : "fail",
    reason: !expectedPartiesMatch
      ? "bundle parties do not match the expected buyer/seller"
      : !signaturesOk
        ? "required buyer/seller signatures are missing or invalid"
        : !refsOk
          ? "one or more referenced artifact signatures are missing or invalid"
          : !anchorBindingAvailable
            ? "the directory has no registered address-role binding for this bundle, so anchoredByRole cannot be verified"
            : !anchorRoleMatches
              ? "bundle anchoredByRole does not match its registered buyer/seller address"
              : verification.reason,
  };
}
