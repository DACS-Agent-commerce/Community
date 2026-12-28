import type { Registration, ScanState, SellerRecord } from "./types.js";
import type { WellKnownAgent } from "./wellknown.js";

/** Add chain discoveries to the working registrations only, after checking any owner signature. */
export function mergeScannedListingAnchors(
  listings: ScanState["listings"],
  registrationFor: (claim: string) => Registration | undefined,
): void {
  for (const [anchor, owner] of Object.entries(listings)) {
    const reg = registrationFor(`did:demos:agent:${owner.replace(/^0x/, "")}`);
    if (reg && !reg.listingAnchors.includes(anchor)) reg.listingAnchors.push(anchor);
  }
}

type PriorListings = Pick<SellerRecord, "listings" | "heldListingVersions" | "unlistedListingVersions" | "crawlListingContentHashes">;
type HeldVersion = NonNullable<SellerRecord["heldListingVersions"]>[number];

const versionKey = (listingId: string, version: number, contentHash: string) =>
  JSON.stringify([listingId, version, contentHash]);

/** Collect evidence across this seller's domains. Only exact identities can match prior versions. */
export function collectUnresolvedWithdrawals(agent: WellKnownAgent, unresolved = {
  anchors: new Set<string>(), hashes: new Set<string>(), listingIds: new Set<string>(), versions: new Set<string>(),
}) {
  // A withdrawal names the same Listing version wherever its signed bytes were stored.
  for (const binding of agent.revocations) {
    unresolved.versions.add(versionKey(binding.listingId, binding.listingVersion, binding.listingContentHash));
  }
  for (const anchor of agent.unresolvedWithdrawalAnchors ?? []) unresolved.anchors.add(anchor);
  for (const hash of agent.incompleteWithdrawalHashes ?? []) if (hash !== "*") unresolved.hashes.add(hash);
  for (const id of agent.incompleteWithdrawalListingIds ?? []) unresolved.listingIds.add(id);
  return unresolved;
}

/** After all mirrors, hold only previously verified versions without an independent pointer. */
export function mergeUnresolvedWithdrawals(
  working: Registration, prior?: PriorListings, unresolved?: ReturnType<typeof collectUnresolvedWithdrawals>,
) {
  if (!prior || !unresolved || !Object.values(unresolved).some(set => set.size)) return;
  for (const [anchor, versions] of priorVersionsByAnchor(prior)) {
    if (working.listingAnchors.includes(anchor)) continue;
    if (!unresolved.anchors.has(anchor) && ![...versions].some(([key, entry]) =>
      unresolved.versions.has(key) || unresolved.hashes.has(entry.contentHash) ||
      unresolved.listingIds.has(entry.listingId))) continue;
    working.listingAnchors.push(anchor);
    // A refresh must not read an unresolved withdrawal as an active offer.
    (working.listingContentHashes ??= {})[anchor] = null;
  }
}

/** A single-seller refresh skips the crawl. Recheck its earlier discoveries, even through consecutive holds. */
export function mergeRefreshListingAnchors(working: Registration, listings: ScanState["listings"], prior?: PriorListings) {
  mergeScannedListingAnchors(listings, (claim) => claim === working.primaryClaim ? working : undefined);
  const anchors = new Set(working.listingAnchors);
  const hashes = { ...working.listingContentHashes };
  for (const anchor of priorVersionsByAnchor(prior).keys()) {
    // As on a full pass, independent registration and scan pointers take precedence.
    if (anchors.has(anchor)) continue;
    anchors.add(anchor);
    // Older catalogs did not save declarations. A previous read cannot supply one.
    hashes[anchor] = prior?.crawlListingContentHashes?.[anchor] ?? null;
  }
  working.listingAnchors = [...anchors];
  if (Object.keys(hashes).length) working.listingContentHashes = hashes;
}

/** A kept summary can also be held. Collapse both sources and older catalogs' duplicate rows. */
export function priorVersionsByAnchor(prior?: PriorListings) {
  const byAnchor = new Map<string, Map<string, HeldVersion>>();
  function add(entry: HeldVersion) {
    const versions = byAnchor.get(entry.locator) ?? new Map<string, HeldVersion>();
    versions.set(versionKey(entry.listingId, entry.version, entry.contentHash), entry);
    byAnchor.set(entry.locator, versions);
  }
  for (const { anchor, listingId, version, contentHash } of prior?.listings ?? []) {
    if (!anchor?.locator) continue;
    add({ locator: anchor.locator, listingId, version, contentHash });
  }
  for (const hidden of prior?.unlistedListingVersions ?? []) add(hidden);
  for (const held of prior?.heldListingVersions ?? []) add(held);
  return byAnchor;
}

/** Hold earlier versions across both unread anchors and incomplete discovery. */
export function listingVersionHolds(
  prior: PriorListings | undefined,
  anchors: readonly string[],
  crawlIncomplete: boolean,
  noteVersion: (listingId: string, version: number, contentHash: string) => void,
  declarations?: Registration["listingContentHashes"],
) {
  const crawlListingContentHashes = { ...declarations };
  const heldListingVersions: HeldVersion[] = [];
  const unlistedListingVersions: HeldVersion[] = [];
  const priorVersions = priorVersionsByAnchor(prior);
  const previouslyUnlisted = new Set(prior?.unlistedListingVersions);
  const holdPriorVersions = (anchor: string) => {
    for (const entry of priorVersions.get(anchor)?.values() ?? []) {
      noteVersion(entry.listingId, entry.version, entry.contentHash);
      // An expired or unpublishable version does not require a live read for well-known export.
      (previouslyUnlisted.has(entry) ? unlistedListingVersions : heldListingVersions).push(entry);
    }
    priorVersions.delete(anchor);
  };
  if (crawlIncomplete) {
    // Missing discovery is neither removal nor authority to publish the anchor's current contents.
    const observed = new Set(anchors);
    for (const anchor of priorVersions.keys()) if (!observed.has(anchor)) {
      crawlListingContentHashes[anchor] = prior?.crawlListingContentHashes?.[anchor] ?? null;
      holdPriorVersions(anchor);
    }
  }
  return { heldListingVersions, unlistedListingVersions, holdPriorVersions, crawlListingContentHashes };
}

/** A settled write can disprove a kept copy. It can never authenticate a new one. */
export class SettledWrites {
  private latest = new Map<string, { txId: number; hash: string | null }>();

  record(locator: string, txId: number, hash: string | null) {
    const previous = this.latest.get(locator);
    if (!previous || txId > previous.txId) this.latest.set(locator, { txId, hash });
    else if (txId === previous.txId && previous.hash !== hash) previous.hash = null;
  }

  permitsCopy(locator: string, storageHash?: string): boolean {
    const write = this.latest.get(locator);
    return !write || (write.hash !== null && write.hash === storageHash);
  }
}
