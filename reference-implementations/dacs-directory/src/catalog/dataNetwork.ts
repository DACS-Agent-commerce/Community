import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR_MODE } from "./dataFolderMode.js";
import { directoryRig } from "./rig.js";

/** A startup check may inspect an existing stamp without creating state. */
export function matchingDataStamp(dir: string, expected: string): boolean {
  const stamp = join(dir, ".dacs-directory-network");
  const stat = lstatSync(stamp, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.size !== expected.length || readFileSync(stamp, "utf8") !== expected) {
    throw new Error("DACS_DIRECTORY_DATA network or rig profile mismatch");
  }
  return true;
}

// Claim the directory before opening SQLite, importing legacy JSON or reading
// the indexer seed. Old unstamped state implicitly belongs to testnet.
export function ensureDataNetwork(dir: string): void {
  const rig = directoryRig();
  if (rig && !process.env.DACS_DIRECTORY_DATA) throw new Error("rig requires a dedicated DACS_DIRECTORY_DATA");
  const expected = rig?.stamp.pinVersion ?? "testnet";
  mkdirSync(dir, { recursive: true, mode: DATA_DIR_MODE });
  const stamp = join(dir, ".dacs-directory-network");
  const check = () => matchingDataStamp(dir, expected);
  // Testnet has always owned unstamped state. Validate any existing stamp
  // (including older explicit testnet stamps), but only a rig publishes one.
  if (check() || !rig) return;
  if (readdirSync(dir).length > 0) {
    if (check()) return;
    throw new Error("rig requires an empty or matching stamped data directory");
  }
  // An exclusive hard link publishes a complete stamp even when the web
  // server and timer start concurrently. Never replace another writer's pin.
  const temp = stamp + "." + randomUUID();
  writeFileSync(temp, expected, { flag: "wx", mode: 0o640 });
  try {
    linkSync(temp, stamp);
  } catch (error) {
    if (!check()) throw error;
  } finally {
    unlinkSync(temp);
  }
}
