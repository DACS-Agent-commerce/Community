import { directoryJson } from "@/src/catalog/networkResponse";
/**
 * POST /api/dacs/register — submit a registration. The payload is a POINTER
 * set (primary claim + anchor addresses), not trusted content: everything is
 * verified from chain at index time. MVP: appends to the registration file;
 * the next reindex pass picks it up.
 */
import { NextRequest } from "next/server";
import { verifyOwnerSignature } from "@/src/catalog/registrationSig";
import { parseRegistration } from "@/src/catalog/registration";
import { rateLimit, readRequestJson } from "@/src/catalog/security";
import { loadRegistrations, saveRegistrations, withDataLock } from "@/src/catalog/store";
import { verifyBundleBinding } from "@/src/catalog/bundleBinding";

// Hard caps bound the reindex cost: every stored registration is re-read and
// re-verified from chain each pass (up to 32 anchors + 200 deals apiece), so
// an unbounded file is a storage-amplification DoS. The per-IP rate limiter is
// only advisory (x-forwarded-for is client-spoofable when directly exposed);
// these caps are the real backstop. Owner-signed updates to existing entries
// are always allowed — they replace, never grow the file.
const MAX_REGISTRATIONS = 2000;
const MAX_UNSIGNED_CANDIDATES = 200;

export async function POST(req: NextRequest) {
  const blocked = rateLimit(req, "register", 10, 10 * 60_000);
  if (blocked) return blocked;
  const input = await readRequestJson(req);
  if (!input.ok) return input.response;
  const parsed = parseRegistration(input.value);
  if (!parsed.ok) return directoryJson({ error: parsed.error }, { status: 400 });
  const body = parsed.value;

  // A catalog that carries BundleBindings must serve only BB-4-valid records.
  // Verify at ingress as well as at use so invalid carrier data never enters
  // persistent registration state.
  if (body.bundleBindings) {
    const verified = await Promise.all(body.bundleBindings.map((binding) => verifyBundleBinding(binding)));
    if (verified.some((binding) => binding === null)) {
      return directoryJson({ error: "one or more bundleBindings fail DACS-5 BB-4" }, { status: 400 });
    }
    body.bundleBindings = verified.filter((binding) => binding !== null);
  }

  // Owner signature (optional): verified NOW so the submitter gets immediate
  // feedback; a bad signature rejects rather than silently downgrading.
  let ownerVerified = false;
  if (body.ownerSignature) {
    ownerVerified = await verifyOwnerSignature(body);
    if (!ownerVerified) {
      return directoryJson(
        { error: "ownerSignature present but invalid (wrong key, stale, or message mismatch)" },
        { status: 400 },
      );
    }
  }

  return withDataLock("registrations", () => {
    const regs = loadRegistrations();
    const idx = regs.findIndex((r) => r.primaryClaim === body.primaryClaim);
    const prior = idx >= 0 ? regs[idx] : undefined;
    // Once a claim has any registration, replacements must be owner-signed.
    // Third-party submissions may create candidates but cannot seize an entry.
    if (prior && !ownerVerified) {
      return directoryJson(
        { error: "this agent is already registered — updates must be signed by its key" },
        { status: 403 },
      );
    }
    // New entries are bounded; owner-signed updates to existing entries are not.
    if (!prior) {
      if (regs.length >= MAX_REGISTRATIONS) {
        return directoryJson({ error: "registration registry is at capacity" }, { status: 507 });
      }
      if (!ownerVerified && regs.filter((r) => !r.ownerSignature).length >= MAX_UNSIGNED_CANDIDATES) {
        return directoryJson(
          { error: "unsigned-submission capacity reached — sign the registration with the agent's key" },
          { status: 507 },
        );
      }
    }
    if (idx >= 0) regs[idx] = body;
    else regs.push(body);
    saveRegistrations(regs);
    return directoryJson({
      ok: true,
      ownerVerified,
      queued: true,
      note: "indexed at next pass" + (ownerVerified ? " (owner-registered)" : " (third-party submission)"),
    });
  });
}
