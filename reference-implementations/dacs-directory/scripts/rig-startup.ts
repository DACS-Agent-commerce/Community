import { readFileSync } from "node:fs";
import { catalogNodeDeployment } from "../src/catalog/listingFinality.js";
import { directoryRig } from "../src/catalog/rig.js";
import { ensureDataNetwork } from "../src/catalog/dataNetwork.js";

export async function checkRigNode(timeoutMs = 30_000) {
  const served = await catalogNodeDeployment(AbortSignal.timeout(timeoutMs));
  if (!served.ok) throw new Error(served.reason);
}

export async function checkRigStartup(built: boolean) {
  const rig = directoryRig();
  if (!rig) throw new Error("requires DACS_DIRECTORY_NETWORK=rig");
  const dir = process.env.DACS_DIRECTORY_DATA;
  if (!dir) throw new Error("rig requires DACS_DIRECTORY_DATA");
  if (built) {
    const { config } = JSON.parse(readFileSync(".next-rig/required-server-files.json", "utf8"));
    if (config?.env?.DACS_BUILD_RIG_HASH !== rig.stamp.hash || config.env.DACS_BUILD_RIG_RPC !== rig.rpc ||
        config.env.DACS_BUILD_RIG_DIRECTORY !== rig.origin) {
      throw new Error("rebuild with this rig profile, Directory origin and RPC before starting");
    }
  }
  await checkRigNode();
  ensureDataNetwork(dir);
  console.warn(`${rig.stamp.label} · profile SHA-256 ${rig.stamp.hash}`);
  return rig;
}
