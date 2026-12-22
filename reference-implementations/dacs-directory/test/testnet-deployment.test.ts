import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FixtureNode } from "./fixtures/kit-listing.js";

// The testnet deployment (deploy/testnet) refuses any network but the Demos
// testnet before the web server or an index pass starts.
const profile = {
  DACS_DIRECTORY_NETWORK: "testnet",
  DEMOS_RPC: "https://rpc.testnet.example.org",
  NEXT_PUBLIC_DEMOS_RPC: "https://rpc.testnet.example.org",
};
Object.assign(process.env, profile);
delete process.env.DEMOS_CHAIN_IDENTITY;
const node = new FixtureNode();
globalThis.fetch = node.fetch;
const { checkTestnetStartup, testnetConfigRefusal, TESTNET_CHAIN_IDENTITIES } = await import("../src/catalog/testnetDeployment.js");

const deployFile = (name: string) => readFileSync(new URL(`../deploy/testnet/${name}`, import.meta.url), "utf8");
const envExample = () => Object.fromEntries(deployFile("directory.env.example").split("\n")
  .filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

test("the profile refuses every network label but testnet, mainnet included", () => {
  for (const network of [undefined, "", "mainnet", "devnet", "Testnet", "rig"]) {
    const refusal = testnetConfigRefusal({ ...profile, DACS_DIRECTORY_NETWORK: network });
    assert.match(String(refusal), /DACS_DIRECTORY_NETWORK must be "testnet"/, String(network));
  }
  assert.equal(testnetConfigRefusal(profile), null);
});

test("an RPC that names mainnet, is not https, carries a user or is missing is refused", () => {
  for (const [name, value, reason] of [
    ["DEMOS_RPC", "https://rpc.mainnet.example.org", /names a mainnet host/],
    ["NEXT_PUBLIC_DEMOS_RPC", "https://mainnet-rpc.example.org", /names a mainnet host/],
    ["DEMOS_RPC", "http://rpc.testnet.example.org", /credential-free https URL/],
    ["DEMOS_RPC", "https://operator@rpc.testnet.example.org", /credential-free https URL/],
    ["NEXT_PUBLIC_DEMOS_RPC", undefined, /must name the testnet RPC/],
    ["DEMOS_RPC", "rpc.testnet.example.org", /absolute https URL/],
  ] as const) {
    assert.match(String(testnetConfigRefusal({ ...profile, [name]: value })), reason, `${name}=${value}`);
  }
});

test("an RPC with leading or trailing whitespace is refused before any node read", async () => {
  const contacted: string[] = [];
  globalThis.fetch = async (input, init) => {
    contacted.push(String(input instanceof Request ? input.url : input));
    return node.fetch(input, init);
  };
  try {
    for (const name of ["DEMOS_RPC", "NEXT_PUBLIC_DEMOS_RPC"] as const) {
      for (const value of [`\u00a0${profile[name]}`, `${profile[name]}\u00a0`, ` ${profile[name]}`, `${profile[name]}\t`, `${profile[name]}\n`]) {
        const reason = `${name} must not have leading or trailing whitespace`;
        assert.equal(testnetConfigRefusal({ ...profile, [name]: value }), reason, JSON.stringify(value));
        process.env[name] = value;
        try {
          assert.deepEqual(await checkTestnetStartup(), { ok: false, reason }, JSON.stringify(value));
        } finally {
          process.env[name] = profile[name];
        }
      }
    }
    assert.deepEqual(contacted, []);
  } finally {
    globalThis.fetch = node.fetch;
  }
});

test("a configured chain identity that is not an accepted chain identity is refused", () => {
  assert.match(String(testnetConfigRefusal({ ...profile, DEMOS_CHAIN_IDENTITY: "ab".repeat(32) })),
    /not an accepted chain identity/);
  assert.equal(testnetConfigRefusal({ ...profile, DEMOS_CHAIN_IDENTITY: TESTNET_CHAIN_IDENTITIES[0].toUpperCase() }), null);
});

test("startup refuses a node that serves another chain", async () => {
  node.chainIdentity = "cd".repeat(32);
  try {
    const result = await checkTestnetStartup();
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, new RegExp(`serves chain ${"cd".repeat(32)}, not the pinned chain`));
  } finally {
    node.chainIdentity = TESTNET_CHAIN_IDENTITIES[0];
  }
});

test("startup refuses a node it cannot read and names that cause", async () => {
  node.down = true;
  try {
    const result = await checkTestnetStartup();
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /^could not read the Demos node's chain/);
  } finally {
    node.down = false;
  }
});

test("startup refuses distinct public and private RPCs before reading either node", async () => {
  const publicNode = new FixtureNode();
  publicNode.chainIdentity = "cd".repeat(32);
  const contacted: string[] = [];
  process.env.NEXT_PUBLIC_DEMOS_RPC = "https://neutral.example.org";
  globalThis.fetch = async (input, init) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    contacted.push(host);
    return (host === "neutral.example.org" ? publicNode : node).fetch(input, init);
  };
  try {
    const result = await checkTestnetStartup();
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /NEXT_PUBLIC_DEMOS_RPC must match DEMOS_RPC/);
    assert.deepEqual(contacted, []);
  } finally {
    process.env.NEXT_PUBLIC_DEMOS_RPC = profile.NEXT_PUBLIC_DEMOS_RPC;
    globalThis.fetch = node.fetch;
  }
});

test("startup accepts the testnet profile on the pinned chain", async () => {
  assert.deepEqual(await checkTestnetStartup(), { ok: true, chainIdentity: TESTNET_CHAIN_IDENTITIES[0] });
});

test("startup checks the compiled RPC before contacting the configured node", async () => {
  const contacted: string[] = [];
  globalThis.fetch = async (input) => { contacted.push(String(input)); throw new Error("unexpected network read"); };
  try {
    for (const builtRpc of ["https://neutral.example.org", "https://rpc.mainnet.example.org", undefined, 42]) {
      const result = await checkTestnetStartup(async () => builtRpc);
      assert.equal(result.ok, false);
      assert.match(result.ok ? "" : result.reason, /built manifest RPC must match NEXT_PUBLIC_DEMOS_RPC/);
    }
    for (const error of [new Error("missing build"), "unreadable route"]) {
      const missing = await checkTestnetStartup(async () => { throw error; });
      assert.equal(missing.ok, false);
      assert.equal(missing.ok ? "" : missing.reason,
        `could not read the built manifest RPC; build with the testnet settings before starting: ${String(error instanceof Error ? error.message : error)}`);
    }
    assert.deepEqual(contacted, []);
  } finally {
    globalThis.fetch = node.fetch;
  }
  assert.deepEqual(await checkTestnetStartup(async () => profile.NEXT_PUBLIC_DEMOS_RPC),
    { ok: true, chainIdentity: TESTNET_CHAIN_IDENTITIES[0] });
});

test("the startup script reads the compiled manifest and refuses a different RPC or a missing build", () => {
  const directory = mkdtempSync(join(tmpdir(), "dacs-built-rpc-"));
  const routeDirectory = join(directory, ".next/server/app/.well-known/dacs-directory.json");
  mkdirSync(routeDirectory, { recursive: true });
  const route = join(routeDirectory, "route.js");
  writeFileSync(route, 'module.exports = { routeModule: { userland: { GET: async () => Response.json({ substrates: { demos: { rpcUrl: "https://neutral.example.org" } } }) } } };');
  const run = () => spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
    fileURLToPath(new URL("../scripts/check-testnet-deployment.ts", import.meta.url)), "--built"], {
    cwd: directory, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, ...profile, TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)) },
  });
  try {
    const mismatch = run();
    assert.equal(mismatch.status, 1, mismatch.stderr);
    assert.match(mismatch.stderr, /built manifest RPC must match NEXT_PUBLIC_DEMOS_RPC/);
    rmSync(route);
    const missing = run();
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /could not read the built manifest RPC/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the startup script exits non-zero on a mainnet profile before contacting a node", () => {
  const child = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-testnet-deployment.ts"], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 60_000,
    env: { ...process.env, ...profile, DACS_DIRECTORY_NETWORK: "mainnet" },
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /refusing to start: DACS_DIRECTORY_NETWORK must be "testnet"/);
});

test("the timer and units retain startup gates, with index refusals recorded inside the CLI lease", () => {
  assert.match(deployFile("dacs-directory-index.timer"), /^OnCalendar=\*:0\/5$/m);
  assert.match(deployFile("dacs-directory-index.timer"), /^Unit=dacs-directory-index\.service$/m);
  assert.equal(envExample().DACS_INDEX_INTERVAL_SECONDS, "300", "status diagnostics use the timer's interval");
  for (const unit of ["dacs-directory.service", "dacs-directory-index.service"]) {
    const text = deployFile(unit);
    const runtime = text.search(/^ExecStartPre=\/usr\/bin\/env node scripts\/check-node-runtime.mjs$/m);
    assert.ok(runtime >= 0 && runtime < text.search(/^ExecStart=/m), unit);
    assert.match(text, /^EnvironmentFile=\/etc\/dacs-directory\/directory\.env$/m, unit);
    assert.match(text, /^StateDirectoryMode=0750$/m, `${unit} keeps the data folder at the mode the install guide sets`);
  }
  const web = deployFile("dacs-directory.service");
  const check = web.search(/^ExecStartPre=\/usr\/bin\/env npm run --silent check:testnet -- --built$/m);
  assert.ok(check >= 0 && check < web.search(/^ExecStart=/m));
  const index = deployFile("dacs-directory-index.service");
  assert.doesNotMatch(index, /^ExecStartPre=.*check:testnet/m, "preflight refusals must reach the run recorder");
  assert.match(index, /^ExecStart=\/usr\/bin\/env npm run --silent index -- --testnet$/m);
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
  assert.equal(scripts["check:testnet"], "tsx scripts/check-testnet-deployment.ts");
});

test("both units run with UMask=0027 so the database files are not readable by other users", () => {
  for (const unit of ["dacs-directory.service", "dacs-directory-index.service"]) {
    assert.match(deployFile(unit), /^UMask=0027$/m, unit);
  }
});

test("the env example is the testnet profile, with example.org placeholders and no secret", () => {
  const env = envExample();
  assert.equal(testnetConfigRefusal(env), null);
  assert.equal(env.DACS_ADMIN_TOKEN, "", "the admin token is generated on the server, never committed");
  for (const name of readdirSync(new URL("../deploy/testnet/", import.meta.url))) {
    for (const host of deployFile(name).match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b(?=[/:\s]|$)/gim) ?? []) {
      if (/\.(?:service|timer|target|env|md|example|json|ts|mjs|sh)$/i.test(host)) continue;
      assert.match(host, /(?:^|\.)example\.org$/i, `${name}: ${host}`);
    }
  }
});
