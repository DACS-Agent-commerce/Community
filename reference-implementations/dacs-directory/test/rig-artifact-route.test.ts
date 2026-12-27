import { isolatedDataDir } from "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// The rig profile must be selected before any route or store module loads.
const env: NodeJS.ProcessEnv = { ...process.env, DACS_DIRECTORY_NETWORK: "rig", DACS_DIRECTORY_RIG_PROFILE: "/fixture",
  DACS_DIRECTORY_HOST: "127.0.0.1", PORT: "8788", NEXT_PUBLIC_DIRECTORY_URL: "http://127.0.0.1:8788",
  DACS_DIRECTORY_DATA: isolatedDataDir, DACS_SCAN_FINALITY_DEPTH: "2" };
for (const name of ["DEMOS_CHAIN_IDENTITY", "DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC", "NODE_TEST_CONTEXT"]) delete env[name];
const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", `
  await import("./test/rig/mock-profile.ts");
  const { db, node, run, standInGate, store } = await import("./test/fixtures/indexed-network.ts");
  const { historyListing, historySeller } = await import("./test/fixtures/rig-create-history.ts");
  const { contentHash } = await import("./src/catalog/canonical.ts");
  const { GET } = await import("./app/api/dacs/artifact/route.ts");
  const { NextRequest } = await import("next/server.js");
  const first = historyListing("tuple");
  const { signature, ...scope } = first;
  const second = { ...scope, offering: { ...scope.offering, title: "Different terms" } };
  second.signature = { ...signature, value: historySeller.sign("dacs-listing:v1:", contentHash(second)) };
  const a = node.history.create(first);
  node.history.transfers(2);
  await run({ nodeDeployment: standInGate });
  const tuple = { listingId: "tuple", version: "1", seller: historySeller.claim };
  async function get(hash, seller = tuple.seller) {
    const query = new URLSearchParams({ ...tuple, seller, listing: "1", contentHash: hash });
    const res = await GET(new NextRequest("http://127.0.0.1:8788/api/dacs/artifact?" + query));
    const body = await res.json();
    return [res.status, body.ref, body.value?.offering.title];
  }
  const hashA = contentHash(first);
  // Model a catalog saved before archive backfill. A matching pointer would mask a failed current lookup.
  db.exec("DELETE FROM kv_state WHERE key LIKE 'listing-version:%'");
  const current = await get(hashA, tuple.seller.replace("did:", "DID:") + "?region=west");
  const saved = store.loadStoredCatalog();
  const stale = structuredClone(saved);
  stale.sellers[0].listings[0].contentHash = contentHash(second);
  store.saveCatalog(stale);
  const mismatch = (await get(contentHash(second)))[0];
  store.saveCatalog(saved);
  const b = node.history.create(second);
  node.history.transfers(2);
  await run({ nodeDeployment: standInGate });
  store.saveCatalog({ catalogVersion: "1", generatedAt: Date.now(), sellers: [] });
  console.log(JSON.stringify({
    current, mismatch, first: [200, a.address, first.offering.title], second: [200, b.address, second.offering.title],
    lookup: store.lookupArchivedListingVersion(tuple)?.kind,
    archived: [await get(hashA), await get(contentHash(second))],
    unknown: (await get("f".repeat(64)))[0],
  }));
`], { encoding: "utf8", env, cwd: new URL("..", import.meta.url).pathname });

function answers() {
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test("rig artifact matches the current seller by CF-3 identity", () => {
  const { current, first, mismatch } = answers();
  assert.deepEqual(current, first);
  assert.equal(mismatch, 502);
});

test("rig artifact selects each exact archived hash without resolving a hashless ambiguity", () => {
  const { lookup, archived, first, second, unknown } = answers();
  assert.equal(lookup, "ambiguous");
  assert.deepEqual(archived, [first, second]);
  assert.equal(unknown, 404);
});
