import { mock } from "node:test";
import { rigFacts } from "../fixtures/rig-facts.js";

/** Seller origins the mocked signed profile approves. */
export const sellerOrigins = ["http://127.0.0.1:8787", "https://seller.example.org"];

const { rpc, pinVersion, chainIdentity } = rigFacts;
const hash = pinVersion.slice("rig/".length);
const profile = {
  hash, record: { pinVersion, chainIdentity },
  sellerOrigins, rpcOrigins: [rpc], directoryOrigins: ["http://127.0.0.1:8788"],
  deployment: { payload: { endpoint: rpc } },
};

// Import this module before any catalog module: they read the rig profile when they load.
process.env.DACS_DIRECTORY_RIG_PROFILE_SHA256 = hash;
const { loadPinnedRigProfile, rigDirectoryOrigin } = await import("../../src/catalog/rigSdk.mjs");
mock.module("../../src/catalog/rigSdk.mjs", {
  namedExports: { loadPinnedRigProfile, rigDirectoryOrigin, rigSdk: () => ({ loadRigProfile: () => profile, privateRpcOrigin: () => true }) },
});
