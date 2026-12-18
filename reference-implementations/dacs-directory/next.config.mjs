import nextEnv from "@next/env";
import { fileURLToPath } from "node:url";
import { loadPinnedRigProfile, rigDirectoryOrigin, rigSdk } from "./src/catalog/rigSdk.mjs";
import { BROWSER_BUFFER_PROVISION, BROWSER_SHIM_FILES } from "./src/shims/browser-shim-files.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ["better-sqlite3"],
  outputFileTracingRoot: new URL(".", import.meta.url).pathname,
  // Only the vendored SDK's pure canonical/crypto/verify modules are bundled;
  // the substrate client and its multichain tree are not application deps.
  // The same verification code runs in-browser and needs Buffer/node:crypto
  // compatibility shims.
  webpack: (config, { isServer, webpack }) => {
    // src/catalog is shared with the tsx CLI (npm run index), which uses
    // NodeNext-style `./x.js` relative imports; teach webpack to fall back
    // to the .ts source when the .js file doesn't exist.
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      ".js": [".js", ".ts", ".tsx"],
    };
    if (!isServer) {
      config.resolve.fallback = { ...config.resolve.fallback, buffer: "buffer" };
      // The SDK's pure verify chain imports node:crypto, node:util and, for the
      // ClaimReference parser (CORE B.1 CF-2) `domain:` hostname check,
      // node:net and node:url. Swap in the shims (@noble for crypto, the
      // WHATWG subset for net/url) so the SAME verification code runs in the
      // browser (verify-only).
      for (const [specifier, shimFile] of Object.entries(BROWSER_SHIM_FILES)) {
        config.plugins.push(
          new webpack.NormalModuleReplacementPlugin(new RegExp(`^${specifier}$`), (resource) => {
            resource.request = new URL(`./src/shims/${shimFile}`, import.meta.url).pathname;
          }),
        );
      }
      // Next registers its own ProvidePlugin for Buffer (the plain npm
      // `buffer`), and the first registration wins, so point that one at the
      // base64url-aware shim instead of adding a second.
      let provided = false;
      for (const plugin of config.plugins) {
        if (plugin instanceof webpack.ProvidePlugin && plugin.definitions.Buffer) {
          plugin.definitions.Buffer = [...BROWSER_BUFFER_PROVISION];
          provided = true;
        }
      }
      if (!provided) {
        config.plugins.push(new webpack.ProvidePlugin({ Buffer: [...BROWSER_BUFFER_PROVISION] }));
      }
    }
    return config;
  },
};
// Keep prerendered pages and browser pins isolated in both directions.
// Only the checked server may open a listener for a rig build.
function rigConfig(phase) {
  if (phase === "phase-development-server" ||
      (phase === "phase-production-server" && process.argv[1] !== fileURLToPath(new URL("./scripts/serve-rig.ts", import.meta.url)))) {
    throw new Error("rig requires npm run start:rig");
  }
  const profile = loadPinnedRigProfile(rigSdk(), operatorEnv.DACS_DIRECTORY_RIG_PROFILE_SHA256);
  const rpc = (process.env.DEMOS_RPC ?? profile.deployment.payload.endpoint).replace(/\/$/, "");
  return {
    ...nextConfig,
    distDir: ".next-rig",
    env: {
      DACS_BUILD_RIG_HASH: operatorEnv.DACS_DIRECTORY_RIG_PROFILE_SHA256,
      DACS_BUILD_RIG_DIRECTORY: rigDirectoryOrigin(profile),
      DACS_BUILD_RIG_CHAIN: profile.record.chainIdentity,
      DACS_BUILD_RIG_PIN: profile.record.pinVersion,
      DACS_BUILD_RIG_RPC: rpc,
      DACS_BUILD_RIG_SELLERS: profile.sellerOrigins.join(","),
    },
  };
}

// Next has already applied .env* by the time it imports this file. Its
// initialEnv snapshot precedes that load. Restore the operator's choice for
// server modules and build workers as well as for the distDir decision.
const operatorEnv = nextEnv.initialEnv ?? process.env;
const network = operatorEnv.DACS_DIRECTORY_NETWORK ?? "testnet";
if (network !== "testnet" && network !== "rig") throw new Error("DACS_DIRECTORY_NETWORK must be testnet or rig");
process.env.DACS_DIRECTORY_NETWORK = network;
export default network === "rig" ? Object.assign(rigConfig, nextConfig) : nextConfig;
