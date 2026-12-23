import Database from "better-sqlite3";
import { join } from "node:path";
import { DATA_DIR, loadCatalogChain } from "../../src/catalog/store.js";
import { SCAN_STATE_SCHEMA_VERSION } from "../../src/catalog/scanState.js";
import type { ScanState } from "../../src/catalog/types.js";
import { blockHash } from "./pinned-node.js";

/**
 * Seed an old on-disk state, independently of canonical production saves. A state at the current schema with a
 * recorded chain rests on the fixture nodes' block 1 unless it names a block, as every complete run saves one.
 */
export function seedScanState(seeded: ScanState): void {
  const state = seeded.schemaVersion !== SCAN_STATE_SCHEMA_VERSION || seeded.chainIdentity === undefined ? seeded
    : { chainBlock: { number: 1, hash: blockHash(1), firstHash: blockHash(1) }, ...seeded };
  const db = new Database(join(DATA_DIR, "directory.sqlite"));
  try {
    db.transaction(() => {
      db.prepare("DELETE FROM kv_state WHERE key='catalog-chain'").run();
      db.prepare("INSERT OR REPLACE INTO kv_state(key,value_json,updated_at) VALUES ('scan-state',?,0)").run(JSON.stringify(state));
    })();
  } finally { db.close(); }
  loadCatalogChain();
}
/** Chain whose current schema replay completed, independent of scanner provenance. */
export const readyChain = () => {
  const control = loadCatalogChain();
  return control?.readySchema === SCAN_STATE_SCHEMA_VERSION ? control.evidenceChain : undefined;
};
