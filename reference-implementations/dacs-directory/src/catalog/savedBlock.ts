/**
 * The block a saved scan position rests on. Both catalog writers read it again before they change anything, so
 * a network that was reset or restored from an older copy is noticed whatever its newest transaction id is.
 * The node reports the block itself: a match shows that it still tells the same history, not that it is true.
 */
import { readBlock, type ChainTip, type PositionBlock } from "./scan.js";
import type { SavedBlock } from "./types.js";

/** What the node's answer says about the history a position was saved from; `reason` names the block. */
export type SavedBlockVerdict = { kind: "same" } | { kind: "reset" | "unknown"; reason: string };

/** The hash of confirmed block `number`, or null when the node has no such block; throws on any other answer. */
async function readBlockHash(number: number): Promise<string | null> {
  try {
    const answer = await readBlock(number);
    if (answer === null) return null;
    const { status, number: answered, hash } = answer as { status?: unknown; number?: unknown; hash?: unknown };
    if (status !== "confirmed" || answered !== number || typeof hash !== "string" || !/^[0-9a-f]{64}$/i.test(hash)) {
      throw new Error("the answer is not a confirmed block with this number and a hash");
    }
    return hash.toLowerCase();
  } catch (error) {
    throw new Error(`block ${number} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function requiredBlockHash(number: number): Promise<string> {
  const hash = await readBlockHash(number);
  if (hash === null) throw new Error(`the node has no block ${number}`);
  return hash;
}

/**
 * Compare `saved` with the node's current history. `newest` must have been read before this call: a node that
 * already named a newer transaction and then has no such block did not merely fall behind. `firstHash` is
 * block 1's hash when the chain gate has read it. Never throws; "unknown" means nothing may be cleared.
 */
export async function checkSavedBlock(saved: SavedBlock, newest: ChainTip | null, firstHash?: string): Promise<SavedBlockVerdict> {
  let missing = "";
  try {
    const hash = await readBlockHash(saved.number);
    if (hash === saved.hash) return { kind: "same" };
    if (hash !== null) return { kind: "reset", reason: `block ${saved.number} has another hash` };
    missing = `the node has no block ${saved.number}, and `;
    if (!newest) return { kind: "unknown", reason: `${missing}its newest transaction could not be read` };
    if ((firstHash ?? await requiredBlockHash(1)) !== saved.firstHash) {
      return { kind: "reset", reason: `${missing}block 1 has another hash` };
    }
    if (newest.blockNumber === null) return { kind: "unknown", reason: `${missing}its newest transaction names no block` };
    return newest.blockNumber >= saved.number
      ? { kind: "reset", reason: `${missing}its newest transaction is in block ${newest.blockNumber}` }
      : { kind: "unknown", reason: `${missing}it may only be behind: its newest transaction is in block ${newest.blockNumber}` };
  } catch (error) {
    return { kind: "unknown", reason: missing + (error instanceof Error ? error.message : String(error)) };
  }
}

/**
 * The block to save with a position. `covered` is what the scan saw of it, `saved` the block this run found
 * unchanged, `firstHash` block 1's hash when the chain gate has read it. An older `saved` block is replaced
 * and a newer one kept. A position that covers no transaction yet rests on block 1. Throws when the node does
 * not give the block.
 */
export async function blockToSave(covered: PositionBlock | undefined, saved: SavedBlock | undefined, firstHash?: string): Promise<SavedBlock> {
  if (covered?.number === null) throw new Error(`transaction ${covered.txId} names no block`);
  const number = covered?.number ?? 1;
  if (saved && number <= saved.number) return saved;
  const first = saved?.firstHash ?? firstHash ?? await requiredBlockHash(1);
  return { number, firstHash: first, hash: number === 1 ? first : covered?.hash ?? await requiredBlockHash(number) };
}
