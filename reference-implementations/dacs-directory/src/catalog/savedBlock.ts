/**
 * The block a saved scan position rests on. Both catalog writers read it again before they change anything, so
 * a network that was reset or restored from an older copy is noticed whatever its newest transaction id is.
 * The node reports the block itself: a match shows that it still tells the same history, not that it is true.
 */
import { parsedObject, readBlock, readTransactionPlace, type ChainTip, type PositionBlock } from "./scan.js";
import type { SavedBlock } from "./types.js";

/** What the node's answer says about the history a position was saved from; `reason` names the block. */
export type SavedBlockVerdict = { kind: "same" } | { kind: "reset" | "unknown"; reason: string };

interface ConfirmedBlock { hash: string; content: unknown }

/** Confirmed block `number`, or null when the node has no such block; throws on any other answer. */
async function readConfirmedBlock(number: number): Promise<ConfirmedBlock | null> {
  try {
    const answer = await readBlock(number);
    if (answer === null) return null;
    const { status, number: answered, hash, content } =
      answer as { status?: unknown; number?: unknown; hash?: unknown; content?: unknown };
    if (status !== "confirmed" || answered !== number || typeof hash !== "string" || !/^[0-9a-f]{64}$/i.test(hash)) {
      throw new Error("the answer is not a confirmed block with this number and a hash");
    }
    return { hash: hash.toLowerCase(), content };
  } catch (error) {
    throw new Error(`block ${number} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function requiredBlock(number: number): Promise<ConfirmedBlock> {
  const block = await readConfirmedBlock(number);
  if (block === null) throw new Error(`the node has no block ${number}`);
  return block;
}

/** Whether the block's ordered transactions name `transactionHash`, which is in lower case. */
function listsTransaction(block: ConfirmedBlock, transactionHash: string): boolean {
  const listed = parsedObject(block.content)?.ordered_transactions;
  return Array.isArray(listed) && listed.some((hash) => typeof hash === "string" && hash.toLowerCase() === transactionHash);
}

/**
 * Compare `saved` with the node's current history. `newest` must have been read before this call: a node that
 * already named a newer transaction and then has no such block did not merely fall behind. `firstHash` is
 * block 1's hash when the chain gate has read it. A missing block is a reset only when a second reading misses
 * it too. Never throws; "unknown" means nothing may be cleared.
 */
export async function checkSavedBlock(saved: SavedBlock, newest: ChainTip | null, firstHash?: string): Promise<SavedBlockVerdict> {
  let missing = "";
  try {
    const block = await readConfirmedBlock(saved.number);
    if (block?.hash === saved.hash) return { kind: "same" };
    if (block !== null) return { kind: "reset", reason: `block ${saved.number} has another hash` };
    missing = `the node has no block ${saved.number}, and `;
    if (!newest) return { kind: "unknown", reason: `${missing}its newest transaction could not be read` };
    let evidence = "block 1 has another hash";
    if ((firstHash ?? (await requiredBlock(1)).hash) === saved.firstHash) {
      if (newest.blockNumber === null) return { kind: "unknown", reason: `${missing}its newest transaction names no block` };
      evidence = `its newest transaction is in block ${newest.blockNumber}`;
      if (newest.blockNumber < saved.number) return { kind: "unknown", reason: `${missing}it may only be behind: ${evidence}` };
    }
    return await readConfirmedBlock(saved.number) === null
      ? { kind: "reset", reason: `${missing}${evidence}` }
      : { kind: "unknown", reason: `${missing}it gave that block when asked again` };
  } catch (error) {
    return { kind: "unknown", reason: missing + (error instanceof Error ? error.message : String(error)) };
  }
}

/**
 * The block to save with a position. `covered` is what the scan saw of it, `saved` the block this run found
 * unchanged, `firstHash` block 1's hash when the chain gate has read it. An older `saved` block is replaced
 * and a newer one kept. A position that covers no transaction yet rests on block 1. A block of another history
 * does not prove the position: a new block must list its transaction, or the node, asked after it gave the block,
 * must still give that transaction the same hash and block (a block may leave a transaction out for good).
 * Throws otherwise, and when the node gives no such block.
 */
export async function blockToSave(covered: PositionBlock | undefined, saved: SavedBlock | undefined, firstHash?: string): Promise<SavedBlock> {
  if (covered?.number === null) throw new Error(`transaction ${covered.txId} names no block`);
  const number = covered?.number ?? 1;
  if (saved && number <= saved.number) return saved;
  const first = saved?.firstHash ?? firstHash ?? (await requiredBlock(1)).hash;
  if (!covered) return { number, firstHash: first, hash: first };
  if (covered.hash) return { number, firstHash: first, hash: covered.hash };
  if (covered.transactionHash === null) throw new Error(`transaction ${covered.txId} has no valid hash`);
  const block = await requiredBlock(number);
  if (!listsTransaction(block, covered.transactionHash)) {
    const place = await readTransactionPlace(covered.txId);
    if (place?.hash !== covered.transactionHash || place.blockNumber !== number) {
      throw new Error(`block ${number} does not list transaction ${covered.txId}, and the node no longer places it there`);
    }
  }
  return { number, firstHash: first, hash: block.hash };
}
