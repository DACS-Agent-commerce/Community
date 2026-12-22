"use client";
/**
 * In-browser deal verification — the directory's thesis feature.
 *
 * The catalog's numbers are §6.3.6 hints. This component repeats strict bundle
 * signer coverage plus referenced-artifact signature/hash checks in-browser.
 * Bytes arrive through /api/dacs/artifact, so this is cryptographic consistency
 * verification rather than an independent chain-inclusion proof.
 */
import { useState } from "react";
// Side-effect: patches the browser Buffer polyfill with base64url support
// (the SDK decodes signature bytes with Buffer.from(x, "base64url")).
import "@/src/shims/buffer";
import { verifyDeal, type DealVerdict } from "@/src/components/verify-deal-evidence";

// Plain-language translations of the protocol's check names.
const REF_LABELS: Record<string, { what: string; means: string }> = {
  "dacs-3-agreement": {
    what: "The agreement",
    means: "what was promised, by whom, at what price — unchanged since it was signed",
  },
  "dacs-4-evidence": {
    what: "The payment record",
    means: "the settlement evidence, including the transaction reference — unchanged",
  },
  "dacs-2-verifyresult": {
    what: "The identity check",
    means: "the vetting that ran before any money moved — unchanged",
  },
  "dacs-1-listing": {
    what: "The original listing",
    means: "the service as it was advertised when this deal was struck — unchanged",
  },
};
const REF_FAIL: Record<string, string> = {
  missing: "can't be found on the chain",
  "invalid-shape": "isn't a valid record",
  "hash-mismatch": "has been ALTERED since the deal was signed",
  unresolved: "couldn't be located",
  unsupported: "can't be checked in this older deal format",
};

export default function VerifyDeal({
  bundleRef,
  buyerOwner,
  expectedSeller,
}: {
  bundleRef: string;
  buyerOwner: string;
  expectedSeller?: string;
}) {
  const [state, setState] = useState<"idle" | "running" | "done" | "error">("idle");
  const [result, setResult] = useState<DealVerdict | null>(null);
  const [error, setError] = useState<string | null>(null);

  const commitmentUnchecked = result?.verdict === "limited" && result.commitment === "unverified";

  const run = async () => {
    setState("running"); setError(null); setResult(null);
    try {
      setResult(await verifyDeal(bundleRef, buyerOwner, expectedSeller));
      setState("done");
    } catch (cause) {
      const message = cause instanceof TypeError
        ? "The chain records could not be reached. Check the network and try again."
        : (cause as Error).message || "The artifact version is unsupported or malformed.";
      setError(message); setState("error");
    }
  };

  return (
    <div aria-live="polite">
      <button className="btn" onClick={run} disabled={state === "running"}>
        {state === "running" ? "Verifying in your browser…" : "Verify this deal in your browser"}
      </button>
      {state === "running" && (
        <ul className="progress-list" aria-label="Verification progress">
          <li className="complete"><span aria-hidden>✓</span>Load the anchored bundle</li>
          <li className="current"><span aria-hidden>●</span>Check signatures and referenced hashes</li>
          <li><span aria-hidden>○</span>Produce a plain-language verdict</li>
        </ul>
      )}
      {error && <div className="verification-summary err" role="alert"><h3>Could not verify</h3><p>{error}</p></div>}
      {result && (
        <>
          <div className={`verification-summary ${result.ok ? "ok" : result.verdict === "limited" ? "limited" : "err"}`}>
            <h3>{result.ok
              ? "✓ Evidence is strictly verified"
              : commitmentUnchecked ? "◇ Signatures and referenced hashes match"
              : result.verdict === "limited"
                ? "◇ Evidence is internally consistent; copy role unverified"
                : "✗ Evidence failed verification"}</h3>
            <p>{result.ok
              ? "The required parties signed, the copy role matches its registered address, and every referenced record matches its bundle hash."
              : commitmentUnchecked ? <>{result.reason}{!result.copyVerified && " The directory also has no registered address for this copy."}</>
              : result.verdict === "limited"
                ? "Signatures and referenced hashes are consistent, but this directory has no registered address-role binding for the copy."
              : result.reason ?? "One or more cryptographic checks failed."}</p>
            <p className="mono">checked {new Date().toLocaleString()}</p>
          </div>
          <ul className="trust-checks" aria-label="Plain-language verification results">
            <li><span className={result.signatures.every((signature) => signature.verdict === "valid") ? "check ok" : "check"}>{result.signatures.every((signature) => signature.verdict === "valid") ? "✓" : "✗"}</span><div><strong>Party signatures</strong><p>Buyer and seller signatures must match the keys named in the bundle.</p></div></li>
            <li><span className={result.refs.every((ref) => ref.verdict === "ok") ? "check ok" : "check"}>{result.refs.every((ref) => ref.verdict === "ok") ? "✓" : "✗"}</span><div><strong>Referenced records</strong><p>Agreement, payment, identity check, and original listing must remain unchanged.</p></div></li>
            <li><span className={result.copyVerified ? "check ok" : "check"}>{result.copyVerified ? "✓" : result.verdict === "limited" ? "?" : "✗"}</span><div><strong>Expected parties and copy address</strong><p>The buyer, seller, and unhashed anchor role must match this directory&apos;s registered copy.</p></div></li>
            {result.commitment && (
              <li>
                <span className={result.commitment === "verified" ? "check ok" : "check"}>{result.commitment === "verified" ? "✓" : "?"}</span>
                <div><strong>Commitment finality</strong><p>{result.commitment === "verified"
                  ? "The signed commitment and its finalized receipt match this agreement on the pinned rig."
                  : "Not verified here. Signatures and hashes alone cannot establish when the agreement became final."}</p></div>
              </li>
            )}
          </ul>
          <details className="technical-disclosure">
            <summary>Technical checks and identifiers</summary>
            <div className="table-scroll" role="region" aria-label="Detailed verification checks" tabIndex={0}>
            <table>
            <thead><tr><th>What we checked</th><th>Result</th></tr></thead>
            <tbody>
              {result.signatures.map((sig) => {
                const role = result.bundle?.parties?.find((p) => p.primaryClaim === sig.party)?.role;
                const who = role ? `The ${role}’s` : "A party’s";
                return (
                  <tr key={sig.party}>
                    <td>
                      {who} signature is {sig.verdict === "valid" ? "cryptographically valid" : "NOT valid"}
                      <div className="mono meta" style={{ marginTop: 2 }}>{sig.party}</div>
                    </td>
                    <td><span className={`badge ${sig.verdict === "valid" ? "ok" : "err"}`}>{sig.verdict === "valid" ? "genuine ✓" : sig.verdict}</span></td>
                  </tr>
                );
              })}
              {result.refs.map((r) => {
                const label = REF_LABELS[r.kind];
                const good = r.verdict === "ok";
                return (
                  <tr key={`${r.kind}/${r.id}`}>
                    <td>
                      <strong>{label?.what ?? r.kind}</strong>{" "}
                      {good ? `— ${label?.means ?? "matches the chain record"}` : `— ${REF_FAIL[r.verdict] ?? r.verdict}`}
                      <div className="mono meta" style={{ marginTop: 2 }}>{r.kind} · {r.id}</div>
                    </td>
                    <td><span className={`badge ${good ? "ok" : "err"}`}>{good ? "untampered ✓" : "problem ✗"}</span></td>
                  </tr>
                );
              })}
            </tbody>
            </table>
            </div>
          </details>
          <div className="card" style={{ marginTop: 14, background: "var(--bg-tinted)" }}>
            <h3>What this verdict does not prove</h3>
            <p className="note">
            These checks ran <em>in your browser</em>, but the records were fetched through this
            website because the Demos RPC is not browser-accessible. This proves internal
            signature/hash consistency; it does <strong>not</strong> independently prove that the
            server returned the bytes currently stored at the claimed chain addresses.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
