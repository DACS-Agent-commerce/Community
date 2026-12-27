import { directoryJson } from "@/src/catalog/networkResponse";
import { NextRequest } from "next/server";
import { contentHash } from "@/src/catalog/canonical";
import { listNotice } from "@/src/catalog/listState";
import { keysetPage, parseBindingPage } from "@/src/catalog/pagination";
import { loadVerifiedBundleBindings } from "@/src/catalog/store";

/**
 * DACS-1 §6.3.6: an unauthenticated read that serves every BB-4-valid BundleBinding this catalog
 * holds for the jobId, whoever signed it, as `{ bindings }`. The BB-6 per-signer budget applies only
 * when a consumer resolves a side, never to what the catalog serves.
 *
 * The store checks BB-4 for the exact saved job data before either response is assembled.
 *
 * Paging is an optional Directory extension. `limit` caps a page and `cursor` is the content hash of
 * the last binding already read: paged replies are ordered by content hash (not grouped by signer) and
 * a page starts after the cursor key, which need not still exist, so a reindex between pages cannot
 * make a page skip a binding present before and after it. A paged reply adds `total` and, while more
 * remain, the next `cursor`. A `cursor` without `limit` returns everything after the cursor. A request
 * with neither is served unhashed and unsorted, so the order of that reply is unspecified.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const { jobId } = await params;
  if (jobId.length < 1 || jobId.length > 160) {
    return directoryJson({ error: "jobId must be 1-160 characters" }, { status: 400 });
  }
  const page = parseBindingPage(request.nextUrl.searchParams.get("limit"), request.nextUrl.searchParams.get("cursor"));
  if (!page.ok) return directoryJson({ error: page.error }, { status: 400 });
  const candidates = loadVerifiedBundleBindings(jobId);
  const notice = listNotice();
  if (page.limit === undefined && page.after === undefined) return directoryJson({ ...notice, bindings: candidates });
  const byContentHash = new Map(candidates.map((binding) => [contentHash(binding), binding]));
  const { values, next } = keysetPage([...byContentHash].map(([key, value]) => ({ key, value })), page);
  if (page.limit === undefined) return directoryJson({ ...notice, bindings: values });
  return directoryJson({ ...notice, bindings: values, total: byContentHash.size, cursor: next });
}
