import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("Next ignores a rig selector from .env.local in both build config and runtime", t => {
  const dir = mkdtempSync(join(tmpdir(), "directory-next-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(resolve("next.config.mjs"), join(dir, "next.config.mjs"));
  writeFileSync(join(dir, ".env.local"), "DACS_DIRECTORY_NETWORK=rig\nDACS_DIRECTORY_RIG_PROFILE=/not-configured\n");
  const env = { ...process.env, NODE_ENV: "production" };
  delete env.DACS_DIRECTORY_NETWORK;
  delete env.__NEXT_PROCESSED_ENV;
  const script = `
    const loadConfig = require("next/dist/server/config").default;
    const assert = require("node:assert/strict");
    loadConfig("phase-production-build", process.argv[1], { silent: true }).then(config => {
      assert.equal(config.distDir, ".next");
      assert.equal(process.env.DACS_DIRECTORY_NETWORK, "testnet");
      assert.equal(config.env.DACS_BUILD_RIG_PIN, undefined);
    });
  `;
  execFileSync(process.execPath, ["-e", script, dir], { env, stdio: "pipe" });
});

test("Next rejects DACS_DIRECTORY_NETWORK labels other than testnet or rig", t => {
  const dir = mkdtempSync(join(tmpdir(), "directory-next-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(resolve("next.config.mjs"), join(dir, "next.config.mjs"));
  const script = `
    (async () => {
      const loadConfig = require("next/dist/server/config").default;
      try {
        await loadConfig("phase-production-build", process.argv[1], { silent: true });
        process.exit(2);
      } catch (error) {
        if (!/DACS_DIRECTORY_NETWORK must be testnet or rig/.test(String(error?.message))) {
          console.error(error);
          process.exit(3);
        }
      }
    })();
  `;
  for (const label of ["mainnet", "Rig", "rig ", ""]) {
    const env = { ...process.env, NODE_ENV: "production", DACS_DIRECTORY_NETWORK: label };
    delete env.__NEXT_PROCESSED_ENV;
    execFileSync(process.execPath, ["-e", script, dir], { env, stdio: "pipe" });
  }
});
