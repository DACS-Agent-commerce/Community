import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { contentHash } from "@kynesyslabs/dacs/canonical";
import { kitListing, kitSeller } from "../fixtures/kit-listing.js";
import { verifyListing, verifyStoredListing } from "../../src/catalog/listingVerification.js";
import { catalogJson } from "../../src/catalog/http.js";
import { directoryRig } from "../../src/catalog/rig.js";
import { GET as manifest } from "../../app/.well-known/dacs-directory.json/route.js";
import { GET as listings } from "../../app/api/dacs/listings/route.js";
import { GET as artifact } from "../../app/api/dacs/artifact/route.js";
import { GET as health } from "../../app/api/health/route.js";

const stamp = directoryRig()!.stamp;
assert.equal(stamp.hash, process.env.EXPECTED_HASH);
assert.equal(stamp.pinVersion, "rig/" + stamp.hash);
assert.equal(stamp.label, "rig — not testnet");
const seller = kitSeller(19);
const { signature, ...scope } = kitListing(seller, { notBefore: Date.now() - 1000 });
function signed(fields: Record<string, unknown>) {
  const draft = { ...scope, ...fields };
  return { ...draft, signature: { algorithm: "ed25519", signer: seller.claim, value: seller.sign("dacs-listing:v1:", contentHash(draft)) } };
}
const listing = signed({ pinVersion: stamp.pinVersion, chainIdentity: stamp.chainIdentity });
assert.ok(await verifyListing(listing));
assert.ok(await verifyListing(signed({ profile: { pinVersion: stamp.pinVersion, chainIdentity: stamp.chainIdentity } })));
for (const fields of [{}, { pinVersion: "rig/" + "f".repeat(64) },
  { pinVersion: stamp.pinVersion, chainIdentity: "f".repeat(64) },
  { pinVersion: stamp.pinVersion, profile: { pinVersion: "other" } }]) {
  const wrong = signed(fields);
  assert.equal(await verifyListing(wrong), null);
  assert.equal(await verifyStoredListing(wrong, "stor-" + "0".repeat(40)), null);
}

const req = new NextRequest("http://127.0.0.1/api/dacs/listings");
const discovery = await manifest(req);
const doc = await discovery.clone().json();
assert.equal(doc.substrates.demos.network, "rig");
assert.equal(doc.substrates.demos.pinVersion, stamp.pinVersion);
assert.equal(doc.substrates.demos.rpcUrl, process.env.EXPECTED_RPC);
const refused = await artifact(req);
assert.equal(refused.status, 400);
for (const response of [discovery, await health(), await listings(req), refused]) {
  assert.equal(response.headers.get("x-dacs-profile-hash"), stamp.hash);
  assert.deepEqual((await response.json()).networkProfile, stamp);
}

const raw = catalogJson(req, listing, { rawDocument: true });
assert.deepEqual(await raw.json(), listing);
assert.equal(raw.headers.get("x-dacs-label"), "rig - not testnet");
req.headers.set("if-none-match", raw.headers.get("etag")!);
const cached = catalogJson(req, listing, { rawDocument: true });
assert.equal(cached.status, 304);
assert.equal(cached.headers.get("x-dacs-profile-hash"), stamp.hash);
