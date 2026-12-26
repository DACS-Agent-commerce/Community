/** Claiming a fresh data directory for the private test mode: concurrent starts and leftover stamp files. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { rigFacts } from "../fixtures/rig-facts.js";
import "./mock-profile.js";

const { ensureDataNetwork } = await import("../../src/catalog/dataNetwork.js");
const { pinVersion } = rigFacts;
const STAMP = ".dacs-directory-network";
const LEFTOVER = STAMP + ".0f8fad5b-d9cb-469f-a165-70867728950e";
const refusal = /empty or matching stamped data directory/;

function freshDir(t: TestContext): string {
  const dir = mkdtempSync(join(process.env.DACS_DIRECTORY_DATA!, "stamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run this file again as a second process that only claims `dir`. */
function secondProcess(dir: string) {
  const { status, stderr } = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], {
    encoding: "utf8", timeout: 20_000, env: { ...process.env, CLAIM_DIR: dir },
  });
  assert.equal(status, 0, stderr);
}

/** Replace one fs function for the first call only; `t` restores it. */
function once(t: TestContext, name: "linkSync" | "writeFileSync", before: (...args: unknown[]) => void) {
  const original = fs[name] as (...args: unknown[]) => unknown;
  const restore = () => { Object.assign(fs, { [name]: original }); syncBuiltinESMExports(); };
  Object.assign(fs, { [name]: (...args: unknown[]) => { restore(); before(...args); return original(...args); } });
  syncBuiltinESMExports();
  t.after(restore);
}

if (process.env.CLAIM_DIR) {
  ensureDataNetwork(process.env.CLAIM_DIR);
} else {
  test("a second process that starts before the stamp is linked agrees on the same stamp", t => {
    const dir = freshDir(t);
    let ran = false;
    once(t, "linkSync", () => {
      assert.deepEqual(readdirSync(dir).map(name => name.startsWith(STAMP + ".")), [true]);
      secondProcess(dir);
      assert.equal(readFileSync(join(dir, STAMP), "utf8"), pinVersion);
      ran = true;
    });
    ensureDataNetwork(dir);
    assert.ok(ran);
    assert.deepEqual(readdirSync(dir), [STAMP]);
    assert.equal(readFileSync(join(dir, STAMP), "utf8"), pinVersion);
  });

  for (const [name, content] of [["complete", pinVersion], ["half-written", pinVersion.slice(0, 20)], ["empty", ""]]) {
    test(`a stamp file left behind by a crash (${name}) does not block the next start`, t => {
      const dir = freshDir(t);
      writeFileSync(join(dir, LEFTOVER), content);
      ensureDataNetwork(dir);
      assert.equal(readFileSync(join(dir, STAMP), "utf8"), pinVersion);
      assert.equal(readFileSync(join(dir, LEFTOVER), "utf8"), content);
      // The stamp decides from here on.
      ensureDataNetwork(dir);
    });
  }

  test("any other entry in an unstamped directory is still refused and left in place", t => {
    const cases: [string, (path: string) => void][] = [
      ["directory.sqlite", path => writeFileSync(path, "data")],
      // The right name with another profile's pin, with more than a stamp, or not a regular file.
      [LEFTOVER, path => writeFileSync(path, "rig/" + "f".repeat(64))],
      [LEFTOVER, path => writeFileSync(path, pinVersion + "\n")],
      [LEFTOVER, path => mkdirSync(path)],
      [LEFTOVER, path => symlinkSync(join(process.env.DACS_DIRECTORY_DATA!, "elsewhere"), path)],
      // The right content under another name.
      [STAMP + ".bak", path => writeFileSync(path, pinVersion)],
      [LEFTOVER + ".old", path => writeFileSync(path, pinVersion)],
      ["copy" + LEFTOVER, path => writeFileSync(path, pinVersion)],
    ];
    for (const [name, create] of cases) {
      const dir = freshDir(t);
      create(join(dir, name));
      const before = fs.lstatSync(join(dir, name), { bigint: true });
      assert.throws(() => ensureDataNetwork(dir), refusal, name);
      const after = fs.lstatSync(join(dir, name), { bigint: true });
      assert.deepEqual([after.ino, after.mtimeNs, after.size], [before.ino, before.mtimeNs, before.size], name);
      assert.deepEqual(readdirSync(dir), [name]);
    }
  });

  test("a leftover stamp file does not hide other data", t => {
    const dir = freshDir(t);
    writeFileSync(join(dir, LEFTOVER), pinVersion);
    writeFileSync(join(dir, "registrations.json"), "[]");
    assert.throws(() => ensureDataNetwork(dir), refusal);
    assert.equal(existsSync(join(dir, STAMP)), false);
    assert.equal(readFileSync(join(dir, "registrations.json"), "utf8"), "[]");
  });
}
