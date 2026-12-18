import { loadPinnedRigProfile, rigDirectoryOrigin, rigSdk } from "./rigSdk.mjs";
import { isIP } from "node:net";

// The reviewed testnet SDK predates /rig. Resolve the optional Node-only
// entry point at runtime, never in the browser or during a testnet build.
interface RigSdk {
  loadRigProfile(path: string): {
    hash: string;
    chain: { genesisHash: string; chainId: string | null; genesisDataHash: string };
    blockTwoHash: string;
    signatureChainId: number;
    rpcOrigins: readonly string[];
    sellerOrigins: readonly string[];
    directoryOrigins: readonly string[];
    record: { pinVersion: string; chainIdentity: string };
    deployment: { payload: { endpoint: string; commit: string; dirty: boolean; reportedVersion: string; artifactSha256: string } };
  };
  privateRpcOrigin(value: string): boolean;
}

function readRig() {
  const sdk: RigSdk = rigSdk();
  const profile = loadPinnedRigProfile(sdk, process.env.DACS_DIRECTORY_RIG_PROFILE_SHA256);
  const { chainIdentity, pinVersion } = profile.record;
  if (process.env.DACS_BUILD_RIG_HASH && profile.hash !== process.env.DACS_BUILD_RIG_HASH) {
    throw new Error("rig profile differs from the built profile");
  }
  const rpc = (process.env.DEMOS_RPC ?? profile.deployment.payload.endpoint).replace(/\/$/, "");
  const advertised = (process.env.NEXT_PUBLIC_DEMOS_RPC ?? rpc).replace(/\/$/, "");
  if (!profile.rpcOrigins.includes(rpc) || advertised !== rpc) {
    throw new Error("rig requires a single RPC origin listed in the signed profile");
  }
  if (process.env.DEMOS_CHAIN_IDENTITY && process.env.DEMOS_CHAIN_IDENTITY !== chainIdentity) {
    throw new Error("DEMOS_CHAIN_IDENTITY disagrees with the rig profile");
  }
  const host = process.env.DACS_DIRECTORY_HOST ?? "127.0.0.1";
  if (!isIP(host) || !sdk.privateRpcOrigin(`http://${host === "::1" ? "[::1]" : host}`)) {
    throw new Error("rig requires a loopback or RFC 1918 DACS_DIRECTORY_HOST");
  }
  const label = "rig — not testnet";
  const stamp = { kind: "rig", label, hash: profile.hash, chainIdentity, pinVersion } as const;
  return { profile, stamp, rpc, host, origin: rigDirectoryOrigin(profile) };
}

let cached: ReturnType<typeof readRig> | undefined;
export function directoryRig() {
  const network = process.env.DACS_DIRECTORY_NETWORK ?? "testnet";
  if (network === "testnet") return null;
  if (network !== "rig") throw new Error("DACS_DIRECTORY_NETWORK must be testnet or rig");
  return cached ??= readRig();
}

export function demosRpc(): string {
  return directoryRig()?.rpc ?? (process.env.DEMOS_RPC ?? "https://demosnode.discus.sh/").replace(/\/$/, "");
}

/** Only public pins and the allowed seller origins enter the browser build. */
export function listingNetworkPin() {
  if (typeof window === "undefined") {
    const rig = directoryRig();
    return rig && { ...rig.stamp, sellerOrigins: rig.profile.sellerOrigins };
  }
  const pinVersion = process.env.DACS_BUILD_RIG_PIN;
  const chainIdentity = process.env.DACS_BUILD_RIG_CHAIN;
  if (pinVersion && !chainIdentity) throw new Error("rig build is missing the chain identity");
  return pinVersion && chainIdentity ? { pinVersion, chainIdentity,
    sellerOrigins: (process.env.DACS_BUILD_RIG_SELLERS ?? "").split(",").filter(Boolean) } : undefined;
}
