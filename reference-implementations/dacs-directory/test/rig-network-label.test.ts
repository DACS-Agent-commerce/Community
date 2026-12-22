import assert from "node:assert/strict";
import test from "node:test";
import { demosRpc, directoryRig } from "../src/catalog/rig.js";

test("directoryRig returns null and demosRpc keeps fallback RPC for labels other than rig", () => {
  const previousNetwork = process.env.DACS_DIRECTORY_NETWORK;
  const previousRpc = process.env.DEMOS_RPC;
  try {
    process.env.DEMOS_RPC = "https://rpc.example.org/";
    for (const label of ["mainnet", "Rig", "rig ", "", "testnet"]) {
      process.env.DACS_DIRECTORY_NETWORK = label;
      assert.equal(directoryRig(), null, `label=${JSON.stringify(label)}`);
      assert.equal(demosRpc(), "https://rpc.example.org", `label=${JSON.stringify(label)}`);
    }
    delete process.env.DACS_DIRECTORY_NETWORK;
    assert.equal(directoryRig(), null);
    assert.equal(demosRpc(), "https://rpc.example.org");
  } finally {
    if (previousNetwork === undefined) delete process.env.DACS_DIRECTORY_NETWORK;
    else process.env.DACS_DIRECTORY_NETWORK = previousNetwork;
    if (previousRpc === undefined) delete process.env.DEMOS_RPC;
    else process.env.DEMOS_RPC = previousRpc;
  }
});
