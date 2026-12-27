import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR_MODE } from "./dataFolderMode.js";
import { directoryRig } from "./rig.js";

const TEMPORARY_STAMP = /^\.dacs-directory-network\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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

/**
 * A temporary stamp file that `ensureDataNetwork` writes, from a start still running or one that crashed.
 * It holds the expected stamp or, when its writing was cut short, only the first part of it.
 */
function isTemporaryStamp(dir: string, name: string, expected: string): boolean {
  if (!TEMPORARY_STAMP.test(name)) return false;
  const path = join(dir, name);
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= expected.length && expected.startsWith(readFileSync(path, "utf8"));
  } catch (error) {
    // The start that wrote it has just removed it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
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
  // Temporary stamp files are not data. They stay in place, since another start may still need its own.
  if (!readdirSync(dir).every(name => isTemporaryStamp(dir, name, expected))) {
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
