import { canonicalize, contentHash, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { pinnedChainIdentity } from "../../src/catalog/nodeDeployment.js";
import { kitListing, kitSeller, type Artifact } from "./kit-listing.js";
import { pinnedNodeAnswer } from "./pinned-node.js";
import { rigFacts } from "./rig-facts.js";

/** The same key as the seller of `current-evidence.ts`, so its Listings and deals fit this history. */
export const historySeller = kitSeller(12);
const programName = "dacs1:listing:history";
const notBefore = Date.now() - 1_000;

/** A signed Listing with no seller endpoint, valid from one second before the test started. */
export function historyListing(listingId: string): Artifact {
  const { signature: _signature, ...draft } = kitListing(historySeller, { listingId, notBefore });
  const { publicEndpoint: _publicEndpoint, ...seller } = draft.seller as Artifact;
  const scope = { ...draft, seller };
  return { ...scope, signature: { algorithm: "ed25519", signer: historySeller.claim,
    value: historySeller.sign("dacs-listing:v1:", contentHash(scope)) } };
}

/** The metadata a seller CREATE on the fixture rig carries for `listing`. */
function createMetadata(listing: Artifact): Artifact {
  const fields = ["dacs-demos-network-binding/v1", "demos-testnet", rigFacts.chainIdentity, rigFacts.pinVersion,
    `${rigFacts.rpc}/`, "dacs-seller-tp1-node"];
  const [bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority] = fields;
  return {
    artifactKind: "Listing", contentHash: contentHash(listing), envelopeHash: sha256Hex(canonicalize(listing)),
    networkBinding: { bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority,
      bindingId: sha256Hex(JSON.stringify(fields)) },
  };
}

type DeriveStorageAddress = (owner: string, name: string, nonce: number, salt: string) => string;
const ordinaryListing = historyListing("ordinary");
const ordinaryMetadata = createMetadata(ordinaryListing);

/**
 * An in-memory Demos node with a transaction history of Listing CREATEs, one per block, each with its own
 * address. The catalog's address derivation is passed in because its module reads the network settings
 * when it loads.
 */
export class CreateHistory {
  readonly rows: Array<Record<string, unknown> & { id: number }> = [];
  readonly programs = new Map<string, { owner: string; programName: string; data: unknown }>();
  /** Replaces the confirmed block a CREATE's block number is answered with. */
  readonly blockReplies = new Map<number, () => Response | Promise<Response>>();
  /** Block numbers read, in order. */
  blockReads: number[] = [];
  storageReads = 0;
  /** Answers instead of the transaction history when set; undefined answers the page as usual. */
  historyReply: ((page: { start: number | "latest"; limit: number }) => Response | undefined | Promise<Response | undefined>) | undefined;
  /** Names the network: every block hash after block 1 depends on it. */
  network = "history";
  /** Names what block 1's hash depends on. A network restored from an older copy keeps it. */
  firstBlock = "history";
  /** The chain block 1 names as its predecessor. */
  chainIdentity = pinnedChainIdentity();

  constructor(private readonly deriveStorageAddress: DeriveStorageAddress) {}

  /** The block that holds transaction `id`. */
  static blockOf(id: number): number { return 1_000 + id; }

  /** The hash this network gives block `number`. */
  blockHash(number: number): string {
    return sha256Hex(number === 1 ? `first block of ${this.firstBlock}` : `block ${number} of ${this.network}`);
  }

  confirmedBlock(id: number, overrides: Artifact = {}): Response {
    return Response.json({ result: 200, response: {
      status: "confirmed", number: CreateHistory.blockOf(id), hash: this.blockHash(CreateHistory.blockOf(id)),
      content: { timestamp: 1_786_360_000, ordered_transactions: [this.rows[id - 1].hash] },
      validation_data: { signatures: { [`0x${"aa".repeat(32)}`]: `0x${"bb".repeat(64)}` } },
      ...overrides,
    } });
  }

  private add(row: Artifact): number {
    const id = this.rows.length + 1;
    this.rows.push({ id, status: "confirmed", hash: id.toString(16).padStart(64, "0"),
      blockNumber: CreateHistory.blockOf(id), ...row });
    return id;
  }

  /** Append a settled CREATE of `data`, whose program now holds `current`; returns its transaction id and address. */
  create(data: Artifact, current: unknown = data, metadata = createMetadata(data)): { id: number; address: string } {
    const nonce = this.rows.length + 1;
    const address = this.deriveStorageAddress(historySeller.owner, programName, nonce, "");
    const write = { operation: "CREATE_STORAGE_PROGRAM", storageAddress: address, programName, salt: "",
      metadata, data };
    this.programs.set(address, { owner: historySeller.owner, programName, data: current });
    return { address, id: this.add({ type: "storageProgram", to: address, content: JSON.stringify(
      { from: historySeller.owner, nonce, type: "storageProgram", to: address, data: ["storageProgram", write] }) }) };
  }

  /** Append CREATEs whose programs no longer hold a Listing, so only their CREATE proofs cost anything. */
  creates(count: number): void {
    for (let made = 0; made < count; made++) this.create(ordinaryListing, {}, ordinaryMetadata);
  }

  transfers(count: number): void {
    for (let made = 0; made < count; made++) this.add({ type: "transfer", to: historySeller.owner, content: "{}" });
  }

  /** Append a write of another storage program. */
  program(address: string, owner: string, name: string, data: unknown): void {
    this.programs.set(address, { owner, programName: name, data });
    this.add({ type: "storageProgram", to: address, content: "{}" });
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path.startsWith("/storage-program/")) {
      this.storageReads++;
      const program = this.programs.get(path.slice("/storage-program/".length));
      return program ? Response.json({ success: true, ...program })
        : Response.json({ success: false, errorCode: "NOT_FOUND" }, { status: 404 });
    }
    const { message, data } = JSON.parse(String(init?.body)).params[0];
    if (message === "getTransactions") {
      const reply = await this.historyReply?.(data);
      if (reply) return reply;
      const newest = data.start === "latest" ? this.rows.length : Number(data.start);
      return Response.json({ result: 200, response: this.rows.slice(Math.max(0, newest - data.limit), newest).reverse() });
    }
    // Deployed nodes answer block zero with an error; block one's predecessor names the chain.
    const answered = data.blockNumber === 0 || message === "getNetworkInfo"
      ? pinnedNodeAnswer(String(init?.body)) : null;
    if (answered) return answered;
    if (message !== "getBlockByNumber") throw new Error(`unexpected node call ${message}`);
    this.blockReads.push(data.blockNumber);
    return this.blockReplies.get(data.blockNumber)?.() ?? this.block(data.blockNumber);
  };

  private block(number: number): Response {
    if (number === 1) {
      return Response.json({ result: 200, response: { status: "confirmed", number, hash: this.blockHash(number),
        content: { previousHash: this.chainIdentity, timestamp: 1 } } });
    }
    const id = number - CreateHistory.blockOf(0);
    return this.rows[id - 1] ? this.confirmedBlock(id) : Response.json({ result: 200, response: null });
  }
}
