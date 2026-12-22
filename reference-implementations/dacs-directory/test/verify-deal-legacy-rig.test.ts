import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { canonicalize, contentHash, sha256Hex, stripSignature } from "@kynesyslabs/dacs/canonical";
import { ed25519Sign, privateKeyFromSeed } from "@kynesyslabs/dacs/crypto";
import { deriveStorageAddress } from "../src/catalog/chain.js";
import { legacyListingHash } from "../src/catalog/legacyListingHash.js";
import { verifyDeal, verifyDealEvidence } from "../src/components/verify-deal-evidence.js";
import { dids, seeds, vector } from "./fixtures/current-evidence.js";

type Obj = Record<string, unknown>;

const buyer = dids[0];
const seller = dids[1];
const sellerOwner = `0x${seller.slice(-64)}`;
const profileHash = "1".repeat(64);
const pinVersion = `rig/${profileHash}`;
const chainIdentity = "2".repeat(64);
const rpc = "http://127.0.0.1:64202";
const sellerOrigin = "http://127.0.0.1:8787";
const programName = "dacs1:listing:legacy-rig-test";
const listingLocator = deriveStorageAddress(sellerOwner, programName, 1, "");
const buyerBundleLocator = `stor-${"a".repeat(40)}`;
const sellerBundleLocator = `stor-${"b".repeat(40)}`;

function signLegacy(index: number, prefix: string, scope: Obj): string {
  return Buffer.from(
    ed25519Sign(Buffer.from(prefix + legacyListingHash(scope), "utf8"), privateKeyFromSeed(seeds[index])),
  ).toString("base64url");
}

function partySignature(index: number, prefix: string, scope: Obj): Obj {
  return { party: dids[index], algorithm: "ed25519", value: signLegacy(index, prefix, scope) };
}

function makeLegacyListing(extra: Obj = {}): { raw: Obj; contentHash: string } {
  const scope: Obj = {
    agentId: seller,
    serviceId: "svc",
    name: "Legacy service",
    description: "Legacy service for browser rig verification",
    claimRequirements: [],
    supportedNegotiation: ["negotiate-fixed-price"],
    supportedPaymentRails: ["pay-dem"],
    supportedDelivery: ["deliver-attested-payload"],
    ...extra,
  };
  const hash = legacyListingHash(scope);
  return {
    raw: {
      ...scope,
      signature: { algorithm: "ed25519", signer: seller, value: signLegacy(1, "dacs-listing:v1:", scope) },
    },
    contentHash: hash,
  };
}

function makeLegacyDeal(
  jobId: string,
  listingHash: string,
  normativeListingPin = false,
): { agreement: Obj; bundle: Obj } {
  const listingRef = { listingId: "svc", version: 1, contentHash: listingHash };
  const agreementScope: Obj = {
    jobId,
    pattern: "fixed-price",
    buyer,
    seller,
    listingRef: listingLocator,
    ...(normativeListingPin ? { dacsSdkListingPin: listingRef } : {}),
    price: { amount: "1", asset: "DEM", decimals: 18, rail: "pay-dem" },
    delivery: { phase: "deliver-attested-payload", format: "application/json" },
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  const agreement: Obj = {
    ...agreementScope,
    signatures: [0, 1].map((index) => partySignature(index, "dacs-agreement:v1:", agreementScope)),
  };
  const bundleScope: Obj = {
    bundleVersion: "1",
    jobId,
    outcome: "completed",
    listingRef,
    agreementRef: { kind: "dacs-3-agreement", id: `agreement-${jobId}`, contentHash: legacyListingHash(agreementScope) },
    parties: [
      { role: "buyer", primaryClaim: buyer, bundleHash: "a".repeat(64) },
      { role: "seller", primaryClaim: seller, bundleHash: "b".repeat(64) },
    ],
    phaseSummary: [{ index: 0, kind: "commit-agreement", outcome: "ok" }],
    vetRecords: [],
    settlementEvidence: [],
    recipeRegistryVersion: 1,
    railRegistryVersion: 1,
    finalisedAt: 1_700_000_000_000,
  };
  const bundle: Obj = {
    ...bundleScope,
    anchoredByRole: "buyer",
    signatures: [0, 1].map((index) => partySignature(index, "dacs-bundle:v1:", bundleScope)),
  };
  return { agreement, bundle };
}

function currentCreateAnchor(listing: Obj, includeProof: boolean): Obj {
  const fields = [
    "dacs-demos-network-binding/v1",
    "demos-testnet",
    chainIdentity,
    pinVersion,
    `${rpc}/`,
    "dacs-seller-tp1-node",
  ];
  const [bindingVersion, network, boundChain, boundPin, endpoint, transportAuthority] = fields;
  const networkBinding = {
    bindingVersion,
    network,
    chainIdentity: boundChain,
    pinVersion: boundPin,
    endpoint,
    transportAuthority,
    bindingId: sha256Hex(JSON.stringify(fields)),
  };
  const metadata = {
    artifactKind: "Listing",
    networkBinding,
    contentHash: contentHash(listing),
    envelopeHash: sha256Hex(canonicalize(listing)),
  };
  const digest = sha256Hex(canonicalize([pinVersion, chainIdentity, listingLocator, programName, seller, listing]));
  const createProof = `${digest}.${sha256Hex(canonicalize(metadata))}`;
  return {
    owner: sellerOwner,
    programName,
    storageAddress: listingLocator,
    metadata,
    ...(includeProof ? { createProof } : {}),
  };
}

async function withBrowserMode<T>(rigMode: boolean, run: () => Promise<T>): Promise<T> {
  const saved = {
    pin: process.env.DACS_BUILD_RIG_PIN,
    chain: process.env.DACS_BUILD_RIG_CHAIN,
    sellers: process.env.DACS_BUILD_RIG_SELLERS,
    hasWindow: Object.prototype.hasOwnProperty.call(globalThis, "window"),
    windowDesc: Object.getOwnPropertyDescriptor(globalThis, "window"),
  };
  if (rigMode) {
    process.env.DACS_BUILD_RIG_PIN = pinVersion;
    process.env.DACS_BUILD_RIG_CHAIN = chainIdentity;
    process.env.DACS_BUILD_RIG_SELLERS = sellerOrigin;
  } else {
    delete process.env.DACS_BUILD_RIG_PIN;
    delete process.env.DACS_BUILD_RIG_CHAIN;
    delete process.env.DACS_BUILD_RIG_SELLERS;
  }
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  try {
    return await run();
  } finally {
    if (saved.hasWindow && saved.windowDesc) Object.defineProperty(globalThis, "window", saved.windowDesc);
    else Reflect.deleteProperty(globalThis, "window");
    if (saved.pin === undefined) delete process.env.DACS_BUILD_RIG_PIN;
    else process.env.DACS_BUILD_RIG_PIN = saved.pin;
    if (saved.chain === undefined) delete process.env.DACS_BUILD_RIG_CHAIN;
    else process.env.DACS_BUILD_RIG_CHAIN = saved.chain;
    if (saved.sellers === undefined) delete process.env.DACS_BUILD_RIG_SELLERS;
    else process.env.DACS_BUILD_RIG_SELLERS = saved.sellers;
  }
}

function mockDealFetch(
  t: TestContext,
  {
    jobId,
    bundle,
    agreement,
    listing,
    rigAnchor,
  }: {
    jobId: string;
    bundle: Obj;
    agreement: Obj;
    listing: Obj;
    rigAnchor?: Obj;
  },
): void {
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const { pathname, searchParams } = new URL(rawUrl, "http://127.0.0.1");
    if (pathname === "/api/dacs/deal-owners") {
      assert.equal(searchParams.get("jobId"), jobId);
      assert.equal(searchParams.get("bundleRef"), buyerBundleLocator);
      return Response.json({
        owners: { buyer, seller },
        buyerBundleRef: buyerBundleLocator,
        sellerBundleRef: sellerBundleLocator,
      });
    }
    assert.equal(pathname, "/api/dacs/artifact");
    if (searchParams.get("listing") === "1") {
      assert.equal(searchParams.get("ref"), listingLocator);
      return Response.json({
        ref: listingLocator,
        value: listing,
        rigAnchor,
        networkProfile: { pinVersion, chainIdentity },
      });
    }
    if (searchParams.get("owner") === buyer && searchParams.get("name") === `dacs3:agreement:${jobId}`) {
      return Response.json({ value: agreement });
    }
    if (searchParams.get("ref") === buyerBundleLocator) return Response.json({ value: bundle });
    if (searchParams.get("ref") === listingLocator) return Response.json({ value: listing });
    return Response.json({ value: null });
  });
}

test("completed legacy rig deal with signed-pin legacy Listing without CREATE proof is refused", async (t) => {
  const jobId = "rig-legacy-pinned";
  const listed = makeLegacyListing({ pinVersion, chainIdentity });
  const { agreement, bundle } = makeLegacyDeal(jobId, listed.contentHash);
  mockDealFetch(t, {
    jobId,
    bundle,
    agreement,
    listing: listed.raw,
    rigAnchor: { owner: sellerOwner, programName, storageAddress: listingLocator },
  });
  await withBrowserMode(true, async () => {
    const evidence = await verifyDealEvidence(buyerBundleLocator, buyer);
    assert.equal(evidence.signaturesOk, true);
    assert.equal(evidence.refsOk, false);
    assert.equal(evidence.verification.commitment, undefined);

    const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
    assert.equal(verdict.verdict, "fail");
    assert.equal(verdict.ok, false);
    assert.equal(verdict.copyVerified, false);
    assert.equal(verdict.commitment, undefined);
  });
});

test("completed legacy rig deal with CREATE-admitted current Listing reports unverified commitment", async (t) => {
  const jobId = "rig-legacy-create";
  const current = await vector(jobId);
  const { agreement, bundle } = makeLegacyDeal(jobId, contentHash(current.listing), true);
  mockDealFetch(t, {
    jobId,
    bundle,
    agreement,
    listing: current.listing,
    rigAnchor: currentCreateAnchor(current.listing, true),
  });
  await withBrowserMode(true, async () => {
    const evidence = await verifyDealEvidence(buyerBundleLocator, buyer);
    assert.equal(evidence.signaturesOk, true);
    assert.equal(evidence.refsOk, false);
    assert.equal(evidence.verification.ok, false);
    assert.equal(evidence.verification.commitment, "unverified");

    const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
    assert.equal(verdict.verdict, "limited");
    assert.equal(verdict.ok, false);
    assert.equal(verdict.copyVerified, true);
    assert.equal(verdict.commitment, "unverified");
    assert.match(verdict.reason ?? "", /commitment not verified here/i);
  });
});

test("legacy rig deal refuses tampered bundle, unpinned Listing, and missing CREATE proof", async (t) => {
  await t.test("tampered bundle", async (sub) => {
    const jobId = "rig-legacy-tampered";
    const current = await vector(jobId);
    const { agreement, bundle } = makeLegacyDeal(jobId, contentHash(current.listing), true);
    mockDealFetch(sub, {
      jobId,
      bundle: { ...bundle, outcome: "failed-perm" },
      agreement,
      listing: current.listing,
      rigAnchor: currentCreateAnchor(current.listing, true),
    });
    await withBrowserMode(true, async () => {
      const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
      assert.equal(verdict.verdict, "fail");
      assert.equal(verdict.ok, false);
      assert.equal(verdict.commitment, undefined);
    });
  });

  await t.test("unpinned legacy Listing", async (sub) => {
    const jobId = "rig-legacy-unpinned";
    const listed = makeLegacyListing();
    const { agreement, bundle } = makeLegacyDeal(jobId, listed.contentHash);
    mockDealFetch(sub, {
      jobId,
      bundle,
      agreement,
      listing: listed.raw,
      rigAnchor: { owner: sellerOwner, programName, storageAddress: listingLocator },
    });
    await withBrowserMode(true, async () => {
      const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
      assert.equal(verdict.verdict, "fail");
      assert.equal(verdict.ok, false);
      assert.equal(verdict.commitment, undefined);
    });
  });

  await t.test("missing CREATE proof on current Listing", async (sub) => {
    const jobId = "rig-legacy-no-create";
    const current = await vector(jobId);
    const { agreement, bundle } = makeLegacyDeal(jobId, contentHash(current.listing), true);
    mockDealFetch(sub, {
      jobId,
      bundle,
      agreement,
      listing: current.listing,
      rigAnchor: currentCreateAnchor(current.listing, false),
    });
    await withBrowserMode(true, async () => {
      const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
      assert.equal(verdict.verdict, "fail");
      assert.equal(verdict.ok, false);
      assert.equal(verdict.commitment, undefined);
    });
  });

  await t.test("signed-pin current Listing without CREATE proof or networkBinding", async (sub) => {
    const jobId = "rig-legacy-signed-pin-no-create";
    const current = await vector(jobId);
    const pinnedScope: Obj = { ...stripSignature(current.listing), pinVersion, chainIdentity };
    const pinnedHash = contentHash(pinnedScope);
    const pinnedListing: Obj = {
      ...pinnedScope,
      signature: {
        algorithm: "ed25519",
        signer: seller,
        value: Buffer.from(
          ed25519Sign(Buffer.from(`dacs-listing:v1:${pinnedHash}`, "utf8"), privateKeyFromSeed(seeds[1])),
        ).toString("base64url"),
      },
    };
    const { agreement, bundle } = makeLegacyDeal(jobId, pinnedHash, true);
    mockDealFetch(sub, {
      jobId,
      bundle,
      agreement,
      listing: pinnedListing,
      rigAnchor: { owner: sellerOwner, programName, storageAddress: listingLocator },
    });
    await withBrowserMode(true, async () => {
      const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
      assert.equal(verdict.verdict, "fail");
      assert.equal(verdict.ok, false);
      assert.equal(verdict.commitment, undefined);
    });
  });

  await t.test("conflicting copy role", async (sub) => {
    const jobId = "rig-legacy-bad-role";
    const current = await vector(jobId);
    const { agreement, bundle } = makeLegacyDeal(jobId, contentHash(current.listing), true);
    mockDealFetch(sub, {
      jobId,
      bundle: { ...bundle, anchoredByRole: "seller" },
      agreement,
      listing: current.listing,
      rigAnchor: currentCreateAnchor(current.listing, true),
    });
    await withBrowserMode(true, async () => {
      const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
      assert.equal(verdict.verdict, "fail");
      assert.equal(verdict.ok, false);
      assert.match(verdict.reason ?? "", /anchoredByRole/);
    });
  });
});

test("outside rig mode, a completed legacy deal keeps strict-pass verification", async (t) => {
  const jobId = "testnet-legacy-ok";
  const listed = makeLegacyListing();
  const { agreement, bundle } = makeLegacyDeal(jobId, listed.contentHash);
  mockDealFetch(t, {
    jobId,
    bundle,
    agreement,
    listing: listed.raw,
  });
  await withBrowserMode(false, async () => {
    const evidence = await verifyDealEvidence(buyerBundleLocator, buyer);
    assert.equal(evidence.signaturesOk, true);
    assert.equal(evidence.refsOk, true);
    assert.equal(evidence.verification.ok, true);
    assert.equal(evidence.verification.commitment, undefined);

    const verdict = await verifyDeal(buyerBundleLocator, buyer, seller);
    assert.equal(verdict.verdict, "strict-pass");
    assert.equal(verdict.ok, true);
    assert.equal(verdict.copyVerified, true);
    assert.equal(verdict.commitment, undefined);
  });
});
