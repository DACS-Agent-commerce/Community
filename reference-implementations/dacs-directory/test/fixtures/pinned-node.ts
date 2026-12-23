import type { catalogNodeDeployment } from "../../src/catalog/listingFinality.js";
import { PINNED_DEMOS_CHAIN_IDENTITY, PINNED_DEMOS_NODE_BUILDS } from "../../src/catalog/nodeDeployment.js";

// reindexAll and index-now refuse a node that does not name its chain. Offline
// tests either inject one of these deployments or answer the node's chain
// reads with `pinnedNodeAnswer` inside their own fetch stub (subprocess scripts
// import it from "./test/fixtures/pinned-node.ts").

/** The hash the fixture nodes give block `number`. */
export const blockHash = (number: number): string => number === 1 ? "12".repeat(32) : number.toString(16).padStart(64, "0");

/** The hash of transaction `id` on the fixture nodes, where transaction N is in block N unless a test says otherwise. */
export const transactionHash = (id: number): string => id.toString(16).padStart(64, "0");

/** catalogNodeDeployment's report for a clean pinned build serving `chainIdentity`. */
export const nodeOnChain = (chainIdentity: string, warning: string | null = null): typeof catalogNodeDeployment =>
  async () => ({ ok: true, build: PINNED_DEMOS_NODE_BUILDS[0], chainIdentity, firstBlockHash: blockHash(1), warning });

/** A node serving the pinned chain. */
export const onPinnedChain = nodeOnChain(PINNED_DEMOS_CHAIN_IDENTITY);

/** A node re-pointed mid-pass: its n-th deployment read reports `chains[n]`, then the last one. */
export const nodeServingInTurn = (...chains: string[]): typeof catalogNodeDeployment => {
  let reads = 0;
  return async () => nodeOnChain(chains[Math.min(reads++, chains.length - 1)])();
};

type NodeCall = { message?: unknown; data?: { blockNumber?: unknown; start?: unknown } };

function nodeCallOf(body: unknown): NodeCall | undefined {
  if (typeof body !== "string") return undefined;
  try { return (JSON.parse(body) as { params?: NodeCall[] }).params?.[0]; } catch { return undefined; }
}

/**
 * The pinned node's answer to a block or build read (`getBlockByNumber`, `getNetworkInfo`), or null for any other
 * RPC body. A block lists the `listed` transaction hashes, by default the one of the transaction with its number.
 */
export function pinnedNodeAnswer(body: unknown, chainIdentity = PINNED_DEMOS_CHAIN_IDENTITY, listed?: readonly unknown[]): Response | null {
  const call = nodeCallOf(body);
  if (call?.message === "getNetworkInfo") {
    return Response.json({ result: 200, response: { nodeVersion: { commit: PINNED_DEMOS_NODE_BUILDS[0], dirty: false } } });
  }
  if (call?.message !== "getBlockByNumber") return null;
  const number = Number(call.data?.blockNumber);
  // Deployed nodes answer block zero with an error; block one's predecessor names the chain.
  return Response.json(number >= 1
    ? { result: 200, response: { id: number + 1, number, status: "confirmed", hash: blockHash(number),
      content: { previousHash: number === 1 ? chainIdentity : blockHash(number - 1), timestamp: number,
        ordered_transactions: listed ?? [transactionHash(number)] } } }
    : { result: 400, response: "error" });
}

const firstTransfer = { id: 1, status: "confirmed", type: "transfer", hash: "a1".repeat(32), blockNumber: 1, to: "0x1", content: "{}" };

/**
 * The pinned node's answer to any RPC body. Its history is `transactions`, newest first, down to a transfer in
 * block 1 when they do not go that far: a history starts at its first transaction and never with an empty page.
 * A transaction without a hash gets the fixture's own, and a block lists the transactions that name it.
 */
export function quietNodeAnswer(body: unknown, transactions: readonly unknown[] = []): Response {
  const start = nodeCallOf(body)?.message === "getTransactions" ? nodeCallOf(body)?.data?.start : undefined;
  const idOf = (transaction: unknown) => (transaction as { id: number }).id;
  const history = (transactions.some((transaction) => idOf(transaction) <= 1) ? transactions : [...transactions, firstTransfer])
    .map((transaction) => ({ hash: transactionHash(idOf(transaction)), ...(transaction as { id: number; blockNumber?: number }) }));
  const listed = history.filter(({ blockNumber }) => blockNumber === nodeCallOf(body)?.data?.blockNumber).map(({ hash }) => hash);
  return pinnedNodeAnswer(body, undefined, listed.length > 0 ? listed : undefined) ?? Response.json({ result: 200, response: start === undefined ? []
    : history.filter((transaction) => start === "latest" || idOf(transaction) <= Number(start)) });
}
