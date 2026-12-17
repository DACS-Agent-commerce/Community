import { checkRigStartup } from "./rig-startup.js";

await checkRigStartup(process.argv.includes("--built"));
