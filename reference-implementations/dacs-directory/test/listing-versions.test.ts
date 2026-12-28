import assert from "node:assert/strict";
import test from "node:test";
import { decideListingNotice } from "../src/catalog/listingAdmission.js";
import { listingVersionHolds, mergeRefreshListingAnchors, mergeScannedListingAnchors, priorVersionsByAnchor, SettledWrites } from "../src/catalog/listingVersions.js";
import { projectTestnetCatalog } from "../src/catalog/testnetMetrics.js";
import type { ListingSummary, Registration, SellerRecord } from "../src/catalog/types.js";

test("the newest settled write wins regardless of row order, and ambiguous or unknown values hold", () => {
  const writes = new SettledWrites();
  assert.ok(writes.permitsCopy("a"));
  writes.record("a", 9, "first");
  writes.record("a", 7, "earlier");
  assert.ok(writes.permitsCopy("a", "first"));
  assert.ok(!writes.permitsCopy("a", "earlier"));
  assert.ok(!writes.permitsCopy("a"), "an older summary has no whole-value digest");
  writes.record("a", 9, "conflict");
  assert.ok(!writes.permitsCopy("a", "first"));
  assert.ok(!writes.permitsCopy("a", "conflict"));
  writes.record("a", 10, "new");
  assert.ok(writes.permitsCopy("a", "new"));
  writes.record("a", 11, null);
  assert.ok(!writes.permitsCopy("a", "new"));
  assert.ok(writes.permitsCopy("b", "new"));
});

test("identical versions held at independent anchors stay independent", () => {
  const version = { locator: "a", listingId: "offering", version: 3, contentHash: "a".repeat(64) };
  const versions = priorVersionsByAnchor({ listings: [], heldListingVersions: [
    version, { ...version, locator: "b" }, version,
  ] });
  assert.deepEqual([...versions].map(([locator, entries]) => [locator, entries.size]), [["a", 1], ["b", 1]]);
});

test("merging accumulated discoveries respects ownership and existing anchor order", () => {
  const owner = "7".repeat(64);
  const seller = { primaryClaim: "did:demos:agent:" + owner, displayName: "seller", listingAnchors: ["saved", "known"] };
  mergeScannedListingAnchors({ discovered: "0x" + owner, known: owner, unrelated: "0x" + "1".repeat(64) },
    (claim) => claim === seller.primaryClaim ? seller : undefined);
  assert.deepEqual(seller.listingAnchors, ["saved", "known", "discovered"]);
});

test("refresh revisits crawl-only and held-only anchors once, after registered and scanned anchors", () => {
  const owner = "7".repeat(64);
  const seller = { primaryClaim: "did:demos:agent:" + owner, displayName: "seller" };
  const working = { ...seller, listingAnchors: ["registered"] };
  const scanned = { registered: owner, scanned: owner, unrelated: "1".repeat(64) };
  const version = { listingId: "svc", version: 2, contentHash: "a".repeat(64) };
  mergeRefreshListingAnchors(working, scanned, {
    listings: [{ ...version, seller, anchor: { kind: "storage-program", locator: "crawled" },
      offering: { title: "Service", category: "other", tags: [] }, pricing: {}, status: "active", catalogObservedAt: 1 }],
    heldListingVersions: ["scanned", "held", "held"].map((locator) => ({ ...version, locator })),
  });
  assert.deepEqual(working.listingAnchors, ["registered", "scanned", "crawled", "held"]);
});

test("refresh restores hosted hashes only for prior-only anchors and leaves the registration intact", () => {
  const owner = "7".repeat(64);
  const saved = { primaryClaim: "did:demos:agent:" + owner, displayName: "Seller", listingAnchors: ["A"],
    listingContentHashes: { A: "a".repeat(64) } };
  const working: Registration = { ...saved, listingAnchors: [...saved.listingAnchors] };
  const hash = "b".repeat(64);
  const changed = "c".repeat(64);
  const row = { listingId: "svc", version: 2, contentHash: hash };
  mergeRefreshListingAnchors(working, { scanned: owner }, {
    listings: [], heldListingVersions: ["A", "B", "scanned", "legacy"].map((locator) => ({ locator, ...row })),
    unlistedListingVersions: [{ locator: "expired", ...row }],
    crawlListingContentHashes: { A: hash, B: hash, scanned: hash, expired: hash },
  });
  assert.deepEqual(working.listingContentHashes, { A: "a".repeat(64), B: hash, expired: hash, legacy: null });
  assert.deepEqual(saved.listingContentHashes, { A: "a".repeat(64) });
  assert.deepEqual(saved.listingAnchors, ["A"]);
  const decision = decideListingNotice({ ownerSignedAnchor: false,
    declarations: { signed: [], unknown: false, unsigned: working.listingContentHashes?.B ?? undefined },
    evidence: { kind: "verified", contentHash: changed, binding: null } });
  assert.deepEqual(decision, { action: "record", code: "DECLARED_CONTENT_HASH_MISMATCH", publicNotice: false, coordinates: true });
});

test("a new declaration survives an unread anchor and a failed crawl separately from the prior bytes", () => {
  const successor = { locator: "B", listingId: "svc", version: 2, contentHash: "b".repeat(64) };
  const prior = { listings: [], heldListingVersions: [successor], crawlListingContentHashes: { B: successor.contentHash } };
  const declared = { B: "c".repeat(64) };
  const noted: number[] = [];
  const note = (_id: string, version: number) => noted.push(version);
  const unread = listingVersionHolds(prior, ["A", "B"], false, note, declared);
  unread.holdPriorVersions("B");
  assert.deepEqual(unread.crawlListingContentHashes, declared);
  const restored = JSON.parse(JSON.stringify({ listings: [], heldListingVersions: unread.heldListingVersions,
    crawlListingContentHashes: unread.crawlListingContentHashes }));
  const outage = listingVersionHolds(restored, ["A"], true, note);
  const seller: SellerRecord = { primaryClaim: "seller", displayName: "Seller", listings: [], deals: [], cci: [],
    heldListingVersions: outage.heldListingVersions, crawlListingContentHashes: outage.crawlListingContentHashes,
    reputation: { completed: 0, totalAgreements: 0, completionRate: null }, registeredAt: 1, lastIndexedAt: 1 };
  const working: Registration = { primaryClaim: "seller", displayName: "Seller", listingAnchors: ["A"] };
  mergeRefreshListingAnchors(working, {}, seller);
  assert.deepEqual(working.listingContentHashes, declared);
  assert.deepEqual(seller.heldListingVersions, [successor]);
  assert.deepEqual(noted, [2, 2]);
  const projected = projectTestnetCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [seller] });
  assert.ok(!("crawlListingContentHashes" in projected.sellers[0]));
  const removed = listingVersionHolds(seller, ["A"], false, note);
  assert.deepEqual(removed.crawlListingContentHashes, {});
  assert.deepEqual(removed.heldListingVersions, []);
});

test("incomplete crawls hold only missing anchors, through a restart, until complete discovery", () => {
  const successor = { locator: "B", listingId: "svc", version: 2, contentHash: "b".repeat(64) };
  const listed: ListingSummary = { ...successor, anchor: { kind: "storage-program", locator: "B" },
    seller: { primaryClaim: "seller", displayName: "Seller" }, status: "active", catalogObservedAt: 1,
    offering: { title: "Service", category: "other", tags: [] }, pricing: {} };
  const observed = { ...successor, locator: "A", version: 1 };
  const noted: number[] = [];
  const note = (_id: string, version: number) => noted.push(version);
  const first = listingVersionHolds({ listings: [listed], heldListingVersions: [observed, successor] }, ["A"], true, note);
  assert.deepEqual(first.heldListingVersions, [successor]);
  const prior = JSON.parse(JSON.stringify({ listings: [], heldListingVersions: first.heldListingVersions }));
  const next = listingVersionHolds(prior, ["A"], true, note);
  assert.deepEqual(next.heldListingVersions, [successor]);
  assert.deepEqual(listingVersionHolds(prior, ["A"], false, note).heldListingVersions, []);
  assert.deepEqual(noted, [2, 2]);
});

test("an unlisted successor is revisited, survives unread anchors and stays out of public and live held rows", () => {
  const successor = { locator: "B", listingId: "svc", version: 2, contentHash: "b".repeat(64) };
  const prior = { listings: [], unlistedListingVersions: [successor] };
  const reg = { primaryClaim: "seller", displayName: "Seller", listingAnchors: ["A"] };
  mergeRefreshListingAnchors(reg, {}, prior);
  assert.deepEqual(reg.listingAnchors, ["A", "B"]);
  const noted: number[] = [];
  const result = listingVersionHolds(prior, reg.listingAnchors, false, (_, version) => noted.push(version));
  result.holdPriorVersions("B");
  assert.deepEqual(noted, [2]);
  assert.deepEqual(result.unlistedListingVersions, [successor]);
  assert.deepEqual(result.heldListingVersions, []);
  const seller: SellerRecord = { ...prior, primaryClaim: "seller", displayName: "Seller", deals: [], cci: [],
    reputation: { completed: 0, totalAgreements: 0, completionRate: null }, registeredAt: 1, lastIndexedAt: 1 };
  const projected = projectTestnetCatalog({ catalogVersion: "1", generatedAt: 1, sellers: [seller] });
  assert.ok(!("unlistedListingVersions" in projected.sellers[0]));
});

test("a legacy tombstone without an anchor cannot supply a locator or prevent rechecking the others", () => {
  const prior = { listings: [{ status: "revoked" } as ListingSummary],
    heldListingVersions: [{ locator: "B", listingId: "svc", version: 2, contentHash: "b".repeat(64) }] };
  assert.deepEqual([...priorVersionsByAnchor(prior).keys()], ["B"]);
});
