import { ed25519Verify, publicKeyFromRaw } from "@kynesyslabs/dacs/crypto";
import { verifyBundleCore, type BundleVerification } from "../../vendor/dacs-sdk/dist/agent/verifyBundleCore.js";
import { bundleMatchesRegisteredAnchor, hasRequiredBundleSignatures, OLDER_FORMAT_HTTP_SELLER, olderFormatCannotCheck,
  otherRefsOk, registeredAnchorRole, refsPassStrictPolicy, type ResolvedArtifact } from "../catalog/bundlePolicy.js";
import { usesCurrentBundleProfile } from "../catalog/bundleProfile.js";
import type { CommitmentVerifier } from "../catalog/commitmentFinality.js";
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

type SdkRef = BundleVerification["refs"][number];

export type BrowserVerification = Pick<BundleVerification, "ok" | "reason" | "signatures"> & {
  /** `unsupported`: this browser does not check the artifact in the bundle's format. */
  refs: (Omit<SdkRef, "verdict"> & { verdict: SdkRef["verdict"] | "unsupported" })[];
  bundle?: { jobId: string; anchoredByRole?: unknown; parties: { role: string; primaryClaim: string }[] };
  commitment?: "verified" | "unverified";
};

/** Trusted code only. Neither an artifact nor a proxy response can install an authority. */
type RigCommitmentVerifier = CommitmentVerifier & { readonly pinVersion: string; readonly chainIdentity: string };

async function currentRigEvidence(bundleRef: string, raw: Record<string, unknown>,
  commitment?: RigCommitmentVerifier): Promise<BrowserVerification> {
  const parties = Array.isArray(raw.parties) ? raw.parties : [];
  const seller = parties.find(p => p?.role === "seller")?.primaryClaim;
  const graph = await buildCurrentEvidenceGraph(bundleRef, {
    commitment,
    read: async at => at === bundleRef ? raw : fetchArtifact(`ref=${encodeURIComponent(at)}`),
    resolveListing: async ({ listingId, version, contentHash }) => {
      if (typeof seller !== "string" || typeof listingId !== "string" ||
          !Number.isSafeInteger(version) || typeof contentHash !== "string") return null;
      try {
        return await fetchDealListing({ seller, listingId, version: String(version), contentHash });
      } catch (error) {
        // The graph turns an exception into one general reason, which would hide this one.
        return { refusal: (error as Error).message };
      }
    },
  });
  // Only the finality step produces a committed context. Never downgrade an
  // earlier refusal or a failed proof from an installed verifier to "unchecked".
  const committed = graph.credit?.kind === "committed";
  const unchecked = committed && !commitment;
  if (!graph.ok || !graph.signaturesVerified || (!graph.refsVerified && !unchecked)) {
    throw new Error(graph.reason ?? "The deal evidence could not be verified.");
  }
  return {
    ok: graph.refsVerified && !unchecked,
    ...(committed && { commitment: unchecked ? "unverified" : "verified" }),
    bundle: { jobId: String(raw.jobId), anchoredByRole: raw.anchoredByRole, parties },
    signatures: (raw.signatures as { party: string }[]).map(({ party }) => ({ party, verdict: "valid" })),
    refs: graph.artifacts.map(({ kind, locator }) => ({
      kind: kind === "listing" ? "dacs-1-listing" : kind, id: locator, verdict: "ok",
    })),
  };
}

/** The caller additionally binds the verified parties and role to the registered copy address. */
export async function verifyDealEvidence(bundleRef: string, buyerOwner: string, commitment?: RigCommitmentVerifier):
  Promise<{ verification: BrowserVerification; signaturesOk: boolean; refsOk: boolean }> {
  const rawBundle = await fetchArtifact(`ref=${encodeURIComponent(bundleRef)}`);
  const pin = listingNetworkPin();
  if (pin && rawBundle && usesCurrentBundleProfile(rawBundle)) {
    if (commitment && (commitment.pinVersion !== pin.pinVersion || commitment.chainIdentity !== pin.chainIdentity)) {
      throw new Error("The commitment verifier does not match the pinned rig network.");
    }
    const verification = await currentRigEvidence(bundleRef, rawBundle, commitment);
    return { verification, signaturesOk: true, refsOk: verification.ok };
  }

  const resolvedArtifacts: ResolvedArtifact[] = [];
  let listingUnsupported = false;
  const verification = await verifyBundleCore(bundleRef, {
    readArtifact: async (ref) => {
      if (ref === bundleRef) return rawBundle;
      const listing = await fetchDealListing({ ref });
      if (!listing) return null;
      listingUnsupported = await olderFormatCannotCheck(listing, rawBundle, resolvedArtifacts);
      if (listingUnsupported) return null;
      resolvedArtifacts.push({ kind: "dacs-1-listing", ...listing });
      return listing.raw;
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
  if (listingUnsupported) {
    const refs = verification.refs.map((ref) =>
      ref.kind === "dacs-1-listing" ? { ...ref, verdict: "unsupported" as const } : ref);
    const reason = otherRefsOk(verification.refs) ? OLDER_FORMAT_HTTP_SELLER : verification.reason;
    return { verification: { ...verification, refs, reason }, signaturesOk, refsOk: false };
  }
  const refsOk = signaturesOk && await refsPassStrictPolicy(verification, resolvedArtifacts);
  if (pin && refsOk && verification.bundle?.agreementRef) {
    return { verification: { ...verification, ok: false, commitment: "unverified" }, signaturesOk, refsOk: false };
  }
  return { verification, signaturesOk, refsOk };
}

export type DealVerdict = BrowserVerification & { verdict: "strict-pass" | "limited" | "fail"; copyVerified: boolean };

/** Check the signed parties and the registered address before presenting a verdict. */
export async function verifyDeal(bundleRef: string, buyerOwner: string, expectedSeller?: string,
  commitment?: RigCommitmentVerifier): Promise<DealVerdict> {
  const { verification, signaturesOk, refsOk } = await verifyDealEvidence(bundleRef, buyerOwner, commitment);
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
  const fail = (reason: string): DealVerdict => ({
    ...verification, ok: false, copyVerified: false, verdict: "fail", reason,
  });
  if (!expectedPartiesMatch) return fail("bundle parties do not match the expected buyer/seller");
  if (!signaturesOk) return fail("required buyer/seller signatures are missing or invalid");
  const unchecked = verification.commitment === "unverified";
  if (!refsOk && !unchecked) {
    return fail(verification.reason === OLDER_FORMAT_HTTP_SELLER ? OLDER_FORMAT_HTTP_SELLER
      : "one or more referenced artifact signatures are missing or invalid");
  }
  if (anchorBindingAvailable && !anchorRoleMatches) {
    return fail("bundle anchoredByRole does not match its registered buyer/seller address");
  }
  if (unchecked) {
    return {
      ...verification, ok: false, copyVerified: anchorRoleMatches, verdict: "limited",
      reason: "Commitment not verified here. This browser has no authenticated finality verifier for this rig.",
    };
  }
  if (!anchorBindingAvailable) {
    return {
      ...verification, ok: false, copyVerified: false, verdict: verification.ok ? "limited" : "fail",
      reason: "the directory has no registered address-role binding for this bundle, so anchoredByRole cannot be verified",
    };
  }
  return { ...verification, copyVerified: verification.ok, verdict: verification.ok ? "strict-pass" : "fail" };
}
