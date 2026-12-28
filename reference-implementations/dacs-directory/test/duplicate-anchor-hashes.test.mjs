import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  collectUnresolvedWithdrawals, listingVersionHolds, mergeRefreshListingAnchors, mergeUnresolvedWithdrawals,
} from "../src/catalog/listingVersions.ts";

// Exercise the actual crawler without loading Listing verification or the SDK.
// Signature and binding verification have separate integration coverage; these
// stubs let the same row-validation cases run with and without source authority.
const dependencies = new Map([
  ["./listingVerification.js", "export const revocationLogicalAddress = () => 'test-revocation';"],
  ["./canonical.js", `import { createHash } from 'node:crypto';
    export const sha256Hex = raw => createHash('sha256').update(raw).digest('hex');`],
  ["./bundleBinding.js", "export const verifyBundleBinding = async () => null;"],
  ["./primaryClaimKey.js", "export const verifyPrimaryClaimSignature = async () => ({});"],
  ["@kynesyslabs/dacs/artifacts", "export const isRevocationBinding = value => value?.bindingVersion === '1';"],
  ["@kynesyslabs/dacs/identity", "export const sameCanonicalClaimIdentity = (left, right) => left === right;"],
]);
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/catalog/wellknown.ts", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{ name: "crawler-dependencies", setup(builder) {
    builder.onResolve({ filter: /./ }, ({ path }) => dependencies.has(path)
      ? { path, namespace: "crawler-dependency" } : undefined);
    builder.onLoad({ filter: /./, namespace: "crawler-dependency" }, ({ path }) => ({ contents: dependencies.get(path) }));
  } }],
});
const { crawlDomain, crawlDomains } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
const domain = "https://seller.example";
const seller = `did:demos:agent:${"a".repeat(64)}`;
const anchor = `stor-${"1".repeat(40)}`;
const firstHash = "ab".repeat(32);
const secondHash = "cd".repeat(32);
const row = (contentHash, extra = {}) => ({
  listingId: "service", version: 1, contentHash,
  anchor: { kind: "storage-program", locator: anchor }, status: "active",
  summary: { title: "Service", category: "services.test", tags: [] }, ...extra,
});
const revocation = {
  bindingVersion: "1", sellerPrimaryClaim: seller, listingId: "service", listingVersion: 1,
  listingContentHash: firstHash, logicalAddress: "test-revocation",
  markerAnchor: { kind: "storage-program", locator: `stor-${"2".repeat(40)}` },
  markerContentHash: "e".repeat(64),
};

function hosted(listings, signed = false, source = domain) {
  const raw = JSON.stringify({ indexVersion: "1", generatedAt: 1, seller, listings });
  const indexHash = createHash("sha256").update(raw).digest("hex");
  const card = JSON.stringify({ dacs: { dacsVersion: "1", listings: {
    indexUrl: `${source}/listings.json`, indexHash,
    ...(signed ? { publisherSignature: "A".repeat(86) } : {}),
  } } });
  return {
    validateUrl: async (url) => ({ url: new URL(url), ip: "203.0.113.1" }),
    fetchJson: async (url) => {
      const document = url.endsWith("agent.json") ? card : raw;
      return { raw: document, body: JSON.parse(document) };
    },
  };
}

const conflicts = [
  ["complete active rows", row(firstHash)],
  ["missing listing ID", row(firstHash, { listingId: undefined })],
  ["invalid version", row(firstHash, { version: 0 })],
  ["missing summary", row(firstHash, { summary: undefined })],
  ["unknown status", row(firstHash, { status: "unknown" })],
  ["unsupported anchor kind", row(firstHash, { anchor: { kind: "unknown", locator: anchor } })],
  ["uppercase hash", row(firstHash.toUpperCase())],
  ["complete revoked row", row(firstHash, { status: "revoked", revocation })],
];
for (const signed of [false, true]) {
  for (const [name, conflicting] of conflicts) {
    for (const reverse of [false, true]) {
      test(`rejects ${name} with conflicting anchor hashes (signed ${signed}, reversed ${reverse})`, async () => {
        const rows = [conflicting, row(secondHash)];
        const result = await crawlDomain(domain, hosted(reverse ? rows.toReversed() : rows, signed));
        assert.deepEqual(result, { domain, error: "listings.json has conflicting content hashes for the same anchor" });
      });
    }
  }
}

test("complete legacy offers and withdrawals accept non-empty service IDs", async () => {
  for (const signed of [false, true]) for (const listingId of ["pr review", "bad/id", "s".repeat(129)]) {
    const active = row(firstHash, { listingId });
    const offer = await crawlDomain(domain, hosted([active], signed));
    assert.deepEqual(offer.activeListingAnchors, [anchor]);
    assert.deepEqual(offer.contentHashes, { [anchor]: firstHash });
    assert.deepEqual(offer.incompleteWithdrawalHashes, []);

    const binding = { ...revocation, listingId };
    const withdrawn = await crawlDomain(domain, hosted([{ ...active, status: "revoked", revocation: binding }], signed));
    assert.deepEqual(withdrawn.activeListingAnchors, []);
    assert.deepEqual(withdrawn.listingAnchors, [anchor]);
    assert.deepEqual(withdrawn.contentHashes, { [anchor]: firstHash });
    assert.deepEqual(withdrawn.revocations, [binding]);
    assert.deepEqual(withdrawn.incompleteWithdrawalHashes, []);
  }
});

test("incomplete legacy rows carry matching withdrawals without making active offers", async () => {
  const listingId = "pr review";
  const binding = { ...revocation, listingId };
  for (const signed of [false, true]) for (const summary of [undefined, { ...row(firstHash).summary, priceHint: 7 }]) {
    const entry = row(firstHash, { listingId, status: "revoked", revocation: binding, summary });
    const agent = await crawlDomain(domain, hosted([entry], signed));
    assert.deepEqual(agent.revocations, [binding]);
    assert.deepEqual(agent.listingAnchors, [anchor]);
    assert.deepEqual(agent.contentHashes, { [anchor]: firstHash });
    assert.deepEqual(agent.activeListingAnchors, []);
    assert.deepEqual(agent.incompleteWithdrawalHashes, [firstHash]);
    assert.deepEqual(agent.unresolvedWithdrawalAnchors, [anchor]);
    assert.deepEqual(agent.incompleteWithdrawalListingIds, [listingId]);
  }
});

test("a complete withdrawal holds the exact verified successor even at another address", async () => {
  const registered = "stor-" + "3".repeat(40);
  const other = "stor-" + "4".repeat(40);
  const successor = row(firstHash, { version: 2 });
  const withdrawn = { ...successor, anchor: { ...successor.anchor, locator: other },
    status: "revoked", revocation: { ...revocation, listingVersion: 2 } };
  for (const signed of [false, true]) {
    const agent = await crawlDomain(domain, hosted([withdrawn], signed));
    assert.deepEqual(agent.revocations, [withdrawn.revocation]);
    assert.deepEqual(agent.incompleteWithdrawalHashes, []);
    assert.deepEqual(agent.unresolvedWithdrawalAnchors, []);
    const unresolved = collectUnresolvedWithdrawals(agent);
    // The unsigned row cannot introduce an offer. A signed pointer at the new address may itself be unread.
    if (!signed) unresolved.anchors.add(other);
    const pointers = signed ? [registered, other] : [registered];
    const declarations = signed ? { [other]: firstHash } : {};
    const working = { listingAnchors: [...pointers], listingContentHashes: { ...declarations } };
    const prior = { listings: [successor] };
    mergeUnresolvedWithdrawals(working, prior, unresolved);
    assert.deepEqual(working.listingAnchors, [...pointers, anchor]);
    assert.deepEqual(working.listingContentHashes, { ...declarations, [anchor]: null });
    const noted = [];
    const holds = listingVersionHolds(prior, working.listingAnchors, false,
      (...tuple) => noted.push(tuple), working.listingContentHashes);
    holds.holdPriorVersions(anchor);
    assert.deepEqual(noted, [["service", 2, firstHash]]);
    assert.deepEqual(holds.heldListingVersions, [{ locator: anchor, listingId: "service", version: 2, contentHash: firstHash }]);

    const next = { listingAnchors: [registered] };
    mergeUnresolvedWithdrawals(next, { listings: [], ...holds }, unresolved);
    assert.deepEqual(next.listingContentHashes, { [anchor]: null });

    for (const mismatch of [{ listingId: "other" }, { version: 1 }, { contentHash: secondHash }]) {
      const unrelated = { listingAnchors: [registered] };
      mergeUnresolvedWithdrawals(unrelated, { listings: [{ ...successor, ...mismatch }] }, unresolved);
      assert.deepEqual(unrelated, { listingAnchors: [registered] });
    }
    const saved = [{ locator: other, listingId: "service", version: 2, contentHash: secondHash },
      { locator: other, listingId: "service", version: 1, contentHash: firstHash },
      { locator: other, listingId: "other", version: 2, contentHash: firstHash }];
    const local = { listingAnchors: [...pointers], listingContentHashes: { ...declarations } };
    const previous = { listings: [], heldListingVersions: saved };
    mergeUnresolvedWithdrawals(local, previous, unresolved);
    assert.deepEqual(local.listingAnchors, [registered, other]);
    assert.deepEqual(local.listingContentHashes, { [other]: signed ? firstHash : null });
    if (!signed) {
      const held = listingVersionHolds(previous, local.listingAnchors, false, () => {}, local.listingContentHashes);
      held.holdPriorVersions(other);
      assert.deepEqual(held.heldListingVersions, saved);
    }
    const incomplete = await crawlDomain(domain, hosted([{ ...withdrawn, summary: undefined }], signed));
    assert.deepEqual(incomplete.unresolvedWithdrawalAnchors, [other]);
  }
});

test("an unread withdrawal keeps the known successor held until a complete crawl", async () => {
  const registered = "stor-" + "3".repeat(40);
  const successor = row(firstHash, { version: 2 });
  const withdrawn = { ...successor, status: "revoked", revocation: { ...revocation, listingVersion: 2 } };
  const unrelated = row(secondHash, { listingId: "other", version: 2,
    anchor: { kind: "storage-program", locator: "stor-" + "4".repeat(40) } });
  const prior = { listings: [successor, unrelated], crawlListingContentHashes: { [anchor]: firstHash } };
  const cases = [
    ["missing anchor", { anchor: undefined }, []],
    ["string anchor", { anchor }, []],
    ["missing locator", { anchor: { kind: "storage-program" } }, []],
    ["non-string locator", { anchor: { ...successor.anchor, locator: 1 } }, []],
    ["uppercase locator", { anchor: { ...successor.anchor, locator: "stor-" + "A".repeat(40) } }, []],
    ["non-hex locator", { anchor: { ...successor.anchor, locator: "stor-" + "g".repeat(40) } }, []],
    ["short locator", { anchor: { ...successor.anchor, locator: anchor.slice(0, -1) } }, []],
    ["prefixed hash", { contentHash: "sha256-" + firstHash }, [anchor]],
    ["missing hash", { contentHash: undefined }, [anchor]],
    ["non-string hash", { contentHash: 1 }, [anchor]],
    ["non-hex hash", { contentHash: "z".repeat(64) }, [anchor]],
    ["short hash", { contentHash: firstHash.slice(1) }, [anchor]],
    ["missing id", { listingId: undefined }, [anchor]],
    ["empty id", { listingId: "" }, [anchor]],
    ["non-string id", { listingId: 2 }, [anchor]],
    ["legacy slash id with mismatched binding", { listingId: "bad/id" }, [anchor], true],
    ["long legacy id with mismatched binding", { listingId: "s".repeat(129) }, [anchor], true],
    ["missing version", { version: undefined }, [anchor]],
    ["string version", { version: "2" }, [anchor]],
    ["zero version", { version: 0 }, [anchor]],
    ["fractional version", { version: 1.5 }, [anchor]],
    ["unsafe version", { version: Number.MAX_SAFE_INTEGER + 1 }, [anchor]],
    ["only locator", { listingId: null, version: null, contentHash: null, revocation: null }, [anchor]],
    ["only hash", { anchor: null, listingId: null, version: null, contentHash: firstHash.toUpperCase(), revocation: null }, []],
    ["only id", { anchor: null, version: null, contentHash: null, revocation: null }, []],
  ];
  const empty = await crawlDomain(domain, hosted([]));
  assert.ok(!("error" in empty));
  for (const signed of [false, true]) for (const [name, invalid, locators, readable = false] of cases) {
    const result = await crawlDomain(domain, hosted([{ ...withdrawn, ...invalid }], signed));
    assert.ok(!("error" in result), name);
    assert.equal(result.withdrawalAuthenticated, signed, name);
    assert.deepEqual(result.listingAnchors, readable ? [anchor] : [], name);
    assert.deepEqual(result.activeListingAnchors, []);
    assert.deepEqual(result.contentHashes, readable ? { [anchor]: firstHash } : {}, name);
    assert.deepEqual(result.revocations, []);
    assert.deepEqual(result.unresolvedWithdrawalAnchors, locators, name);
    assert.deepEqual(result.incompleteWithdrawalHashes, [result.withdrawalHashes[0] ?? "*"], name);

    const unresolved = collectUnresolvedWithdrawals(result);
    const unknown = { listingAnchors: [registered] };
    mergeUnresolvedWithdrawals(unknown, { listings: [unrelated] }, unresolved);
    assert.deepEqual(unknown, { listingAnchors: [registered] }, name);
    const working = { listingAnchors: [registered] };
    mergeUnresolvedWithdrawals(working, prior, unresolved);
    assert.deepEqual(working.listingAnchors, [registered, anchor], name);
    assert.deepEqual(working.listingContentHashes, { [anchor]: null });
    const noted = [];
    const holds = listingVersionHolds(prior, working.listingAnchors, false,
      (...tuple) => noted.push(tuple), working.listingContentHashes);
    holds.holdPriorVersions(anchor);
    assert.deepEqual(noted, [["service", 2, firstHash]]);
    assert.deepEqual(holds.heldListingVersions, [{ locator: anchor, listingId: "service", version: 2, contentHash: firstHash }]);
    const refresh = { listingAnchors: [registered] };
    mergeRefreshListingAnchors(refresh, {}, { listings: [], ...holds });
    assert.deepEqual(refresh.listingContentHashes, { [anchor]: null });

    const next = { listingAnchors: [registered] };
    mergeUnresolvedWithdrawals(next, { listings: [], ...holds }, collectUnresolvedWithdrawals(empty, unresolved));
    assert.deepEqual(next.listingContentHashes, { [anchor]: null }, name);
    const mirror = { listingAnchors: [registered, anchor], listingContentHashes: { [anchor]: firstHash } };
    mergeUnresolvedWithdrawals(mirror, prior, unresolved);
    assert.deepEqual(mirror.listingContentHashes, { [anchor]: firstHash }, name);
    const removed = { listingAnchors: [registered] };
    mergeUnresolvedWithdrawals(removed, { listings: [], ...holds }, collectUnresolvedWithdrawals(empty));
    assert.deepEqual(removed.listingAnchors, [registered], name);
  }
  const complete = await crawlDomain(domain, hosted([withdrawn]));
  assert.deepEqual(complete.unresolvedWithdrawalAnchors, []);
  assert.deepEqual(complete.listingAnchors, [anchor]);
  assert.deepEqual(complete.contentHashes, { [anchor]: firstHash });
  assert.deepEqual(complete.revocations, [withdrawn.revocation]);
});

test("a later matching duplicate cannot erase an earlier hash conflict", async () => {
  const result = await crawlDomain(domain, hosted([row(firstHash), row(secondHash), row(firstHash)], true));
  assert.ok("error" in result);
});

test("equal duplicate rows retain one active anchor and one declaration", async () => {
  const result = await crawlDomain(domain, hosted([row(firstHash), row(firstHash)], true));
  assert.ok(!("error" in result));
  assert.equal(result.withdrawalAuthenticated, true);
  assert.deepEqual(result.listingAnchors, [anchor]);
  assert.deepEqual(result.activeListingAnchors, [anchor]);
  assert.deepEqual(result.contentHashes, { [anchor]: firstHash });
  assert.deepEqual(result.withdrawalHashes, [firstHash]);
});

for (const signed of [false, true]) {
  for (const reverse of [false, true]) {
    test(`equal normalized hashes retain complete active rows (signed ${signed}, reversed ${reverse})`, async () => {
      const rows = [row(firstHash), row(firstHash.toUpperCase())];
      const result = await crawlDomain(domain, hosted(reverse ? rows.toReversed() : rows, signed));
      assert.ok(!("error" in result));
      assert.deepEqual(result.contentHashes, { [anchor]: firstHash });
      assert.deepEqual(result.activeListingAnchors, [anchor]);
      assert.deepEqual(result.incompleteWithdrawalHashes, []);
    });

    for (const [name, extra] of [
      ["missing listing ID", { listingId: undefined }],
      ["invalid version", { version: 0 }],
      ["missing summary", { summary: undefined }],
      ["unknown status", { status: "unknown" }],
      ["unsupported anchor kind", { anchor: { kind: "unknown", locator: anchor } }],
    ]) {
      test(`equal normalized hashes do not promote ${name} (signed ${signed}, reversed ${reverse})`, async () => {
        const rows = [row(firstHash), row(firstHash.toUpperCase(), extra)];
        const result = await crawlDomain(domain, hosted(reverse ? rows.toReversed() : rows, signed));
        assert.ok(!("error" in result));
        assert.deepEqual(result.contentHashes, { [anchor]: firstHash });
        assert.deepEqual(result.activeListingAnchors, []);
        assert.deepEqual(result.incompleteWithdrawalHashes, [firstHash]);
      });
    }
  }
}

test("different anchors can declare the same or different hashes", async () => {
  const otherAnchor = `stor-${"3".repeat(40)}`;
  for (const hash of [firstHash, secondHash]) {
    const result = await crawlDomain(domain, hosted([
      row(firstHash), row(hash, { anchor: { kind: "storage-program", locator: otherAnchor } }),
    ]));
    assert.ok(!("error" in result));
    assert.deepEqual(result.contentHashes, { [anchor]: firstHash, [otherAnchor]: hash });
    assert.deepEqual(result.activeListingAnchors, [anchor, otherAnchor]);
  }
});

test("a conflicting domain is isolated while a valid peer remains discoverable", async () => {
  const peer = "https://peer.example";
  const bad = hosted([row(firstHash), row(secondHash)], true);
  const good = hosted([row(firstHash)], true, peer);
  const result = await crawlDomains([domain, peer], {
    validateUrl: good.validateUrl,
    fetchJson: (url) => (new URL(url).origin === domain ? bad : good).fetchJson(url),
  });
  assert.deepEqual(result.agents.map(agent => agent.domain), [peer]);
  assert.deepEqual(result.errors, [{ domain, error: "listings.json has conflicting content hashes for the same anchor" }]);
});
