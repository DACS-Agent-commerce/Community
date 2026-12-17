import { directoryJson } from "@/src/catalog/networkResponse";
/**
 * GET /api/dacs/artifact?ref=<address>        — read a raw anchored artifact
 * GET /api/dacs/artifact?owner=<claim>&name=… — read via owner-scoped derivation
 *
 * TRUST MODEL: this proxy fetches bytes because browsers cannot reach the node
 * cross-origin. Browser cryptography validates internal signatures and hashes,
 * but without a chain inclusion proof the proxy/RPC remains trusted for the
 * claim that those exact bytes occupy the requested native address.
 *
 * Replies carry `status`: `present`, `absent` or `invalid` are the node's own
 * answers; an unreachable, slow or failing node is `unavailable` with HTTP 503,
 * never an empty 200, so callers cannot mistake an outage for an absent artifact.
 */
import { NextRequest } from "next/server";
import { readAnchorResult } from "@/src/catalog/chain";
import { resolveProgramAddress } from "@/src/catalog/store";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  let ref = q.get("ref");
  const owner = q.get("owner");
  const name = q.get("name");
  if (!ref && owner && name) {
    ref = resolveProgramAddress(owner, name);
    if (!ref) {
      return directoryJson({ error: "more than one program uses this owner and name; the artifact is indeterminate" }, { status: 409 });
    }
  }
  if (!ref) return directoryJson({ error: "need ?ref= or ?owner=&name=" }, { status: 400 });
  const read = await readAnchorResult(ref);
  if (read.status === "unavailable") {
    return directoryJson({ error: "the node could not be read; the artifact is indeterminate", ref, status: read.status, reason: read.reason, value: null }, { status: 503 });
  }
  return directoryJson({ ref, status: read.status, value: read.status === "present" ? read.record.data : null });
}
