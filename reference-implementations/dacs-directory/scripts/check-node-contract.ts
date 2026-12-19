/**
 * Read-only node contract probe: `npm run check:node -- <exact program name>`.
 * Uses DEMOS_RPC (default as in src/catalog/chain.ts); prints a dated JSON report and exits 1 when
 * the contract does not hold. It sends no transactions.
 */
import { directoryRig } from "../src/catalog/rig.js";
import { checkRigNode } from "./rig-startup.js";
import { probeNodeContract } from "../src/catalog/nodeContract.js";

const programName = process.argv[2];
if (!programName) {
  console.error("usage: npm run check:node -- <exact program name of a known public program>");
  process.exit(2);
}
const rig = directoryRig();
if (rig) await checkRigNode();
const report = await probeNodeContract(rig?.rpc ?? process.env.DEMOS_RPC ?? "https://demosnode.discus.sh/", programName);
console.log(JSON.stringify(rig ? { ...report, networkProfile: rig.stamp } : report, null, 2));
process.exit(report.ok ? 0 : 1);
