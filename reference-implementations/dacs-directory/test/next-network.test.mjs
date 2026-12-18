import assert from "node:assert/strict";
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
