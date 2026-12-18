import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

// Keep exercising the installed SDK when present. A broken installation
// must fail rather than silently switching to the local fixture.
const installed = existsSync("vendor/dacs-sdk-rig");
const { fakeNode } = installed
  ? await import("../../vendor/dacs-sdk-rig/test/rig/fake-node.mjs")
  : await import("./fixture-node.mjs");

const exec = promisify(execFile);
const check = ["--import", "tsx", "scripts/check-rig-deployment.ts"];
const child = (env, args = check) => exec(process.execPath, args, { env, timeout: 30_000 });
const refused = async (env, pattern, args) => {
  await assert.rejects(child(env, args), error => error.code === 1 && pattern.test(error.stderr));
};

test("admit the exact host3 seller CREATE through scan and index", async t => {
  const dir = await mkdtemp(resolve("data", "host3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env, DACS_DIRECTORY_NETWORK: "rig", DACS_DIRECTORY_RIG_PROFILE: "/fixture",
    DACS_DIRECTORY_DATA: dir, DACS_DIRECTORY_HOST: "127.0.0.1",
    PORT: "8788", NEXT_PUBLIC_DIRECTORY_URL: "http://127.0.0.1:8788",
  };
  for (const name of ["DEMOS_CHAIN_IDENTITY", "DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC", "NODE_TEST_CONTEXT"]) delete env[name];
  await child(env, ["--experimental-test-module-mocks", "--import", "tsx", "test/rig/host3.ts"]);
});

test(`signed rig startup, catalog and drift refusals on the ${installed ? "SDK" : "fixture"} loopback node`, async t => {
  const port = process.env.PORT ?? "8788";
  const origin = "http://127.0.0.1:" + port;
  const { chain, info, second, options, hash } = await fakeNode(t, { directoryOrigins: [origin] });
  const dir = await mkdtemp(resolve("data", "smoke-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env, DACS_DIRECTORY_NETWORK: "rig", DACS_DIRECTORY_RIG_PROFILE: options.out,
    DACS_DIRECTORY_DATA: dir, DACS_DIRECTORY_HOST: "127.0.0.1",
    PORT: port, NEXT_PUBLIC_DIRECTORY_URL: origin,
    EXPECTED_HASH: hash, EXPECTED_RPC: options.rpc, NEXT_TELEMETRY_DISABLED: "1",
  };
  if (!installed) {
    env.NODE_OPTIONS = [env.NODE_OPTIONS, "--import=" + new URL("./fixture-sdk.mjs", import.meta.url)].filter(Boolean).join(" ");
  }
  for (const name of ["DEMOS_CHAIN_IDENTITY", "DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC", "NODE_TEST_CONTEXT"]) delete env[name];
  assert.ok((await child(env)).stderr.includes(hash));
  await child(env, ["--import", "tsx", "test/rig/catalog.ts"]);
  await child({ ...env, NEXT_PUBLIC_DIRECTORY_URL: origin + "/" });
  const wrongPort = port === "3401" ? "3402" : "3401";
  await refused({ ...env, PORT: wrongPort }, /PORT must match/);
  for (const other of ["", "http://127.0.0.1:" + wrongPort, origin + "/path", origin + "?", origin.replace("//", "//user@")]) {
    await refused({ ...env, NEXT_PUBLIC_DIRECTORY_URL: other }, /directoryOrigins/);
  }
  await child({ ...env, DEMOS_RPC: options.rpc + "/", DACS_DIRECTORY_HOST: "192.168.3.2" });
  for (const bad of ["https://example.org", "http://127.0.0.1:1", "http://user@127.0.0.1", options.rpc + "/rpc"]) {
    await refused({ ...env, DEMOS_RPC: bad }, /RPC origin/);
  }
  await refused({ ...env, NEXT_PUBLIC_DEMOS_RPC: "https://example.org" }, /RPC origin/);
  for (const host of ["0.0.0.0", "::", "example.org", "203.0.113.1"]) {
    await refused({ ...env, DACS_DIRECTORY_HOST: host }, /DACS_DIRECTORY_HOST/);
  }
  await refused({ ...env, DEMOS_CHAIN_IDENTITY: "f".repeat(64) }, /disagrees/);
  await refused({ ...env, DACS_DIRECTORY_NETWORK: "testnet" }, /network or rig profile mismatch/,
    ["--import", "tsx", "--input-type=module", "-e", 'import "./src/catalog/store.ts"']);
  await refused({ ...env, DACS_DIRECTORY_NETWORK: "testnet", DEMOS_RPC: "https://rpc.example.org",
    NEXT_PUBLIC_DEMOS_RPC: "https://rpc.example.org" }, /non-testnet or unreadable network stamp/,
    ["--import", "tsx", "scripts/check-testnet-deployment.ts"]);
  await refused(env, /no command line overrides/,
    ["--import", "tsx", "scripts/serve-rig.ts", "--hostname", "0.0.0.0"]);
  const marker = join(dir, ".dacs-directory-network");
  for (const stamp of ["testnet", "rig/" + "f".repeat(64)]) {
    await writeFile(marker, stamp);
    await refused(env, /network or rig profile mismatch/);
    assert.equal(await readFile(marker, "utf8"), stamp);
  }
  await rm(marker);
  await refused(env, /empty or matching/);
  const original = await readFile(options.out, "utf8");
  const copy = join(dir, "bad-profile");
  const tp1 = "d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc";
  for (const invalid of [original + "\n", original.replaceAll(chain.genesisHash, tp1),
    original.replace(chain.chainId, "production"), original.replaceAll(options.rpc, "http://example.org"),
    original.replace(info.nodeVersion.commit, "f".repeat(40))]) {
    await writeFile(copy, invalid);
    await refused({ ...env, DACS_DIRECTORY_RIG_PROFILE: copy }, /rig_profile_invalid/);
  }
  await writeFile(marker, "rig/" + hash);
  for (const [object, field, value] of [[chain, "genesisHash", tp1], [chain, "chainId", "other"],
    [chain, "genesisDataHash", "a".repeat(64)], [second, "hash", "b".repeat(64)], [info, "chainId", 42]]) {
    const saved = object[field];
    object[field] = value;
    await refused(env, /rig chain|rig deployment/);
    if (object === second) {
      await refused(env, /rig chain/, ["--import", "tsx", "src/catalog/reindex.ts"]);
      await refused(env, /rig chain/, ["--import", "tsx", "scripts/check-node-contract.ts", "fixture"]);
    }
    object[field] = saved;
  }
  if (process.env.DACS_RIG_SMOKE_BUILD === "1") await checkWeb(env, second);
});

async function checkWeb(env, second) {
  const base = env.NEXT_PUBLIC_DIRECTORY_URL;
  await exec(process.execPath, ["node_modules/next/dist/bin/next", "build"], { env, timeout: 300_000 });
  await child(env, [...check, "--built"]);
  const server = spawn(process.execPath, ["--import", "tsx", "scripts/serve-rig.ts"], { env, stdio: "inherit" });
  try {
    let home;
    for (let attempt = 0; attempt < 120 && server.exitCode === null; attempt++) {
      await delay(250);
      home = await fetch(base).catch(() => undefined);
      if (home) break;
    }
    assert.equal(home?.status, 200);
    const html = await home.text();
    assert.ok(html.includes(env.EXPECTED_HASH) && html.includes("rig — not testnet"));
    for (const path of ["/api/dacs/listings", "/api/dacs/status", "/.well-known/dacs-directory.json"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      assert.equal((await response.json()).networkProfile.hash, env.EXPECTED_HASH);
    }
    second.hash = "e".repeat(64);
    assert.equal((await fetch(base + "/api/dacs/listings")).status, 503);
  } finally { server.kill(); }
}
