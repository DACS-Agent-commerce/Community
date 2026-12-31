import type { ConfirmedBlock } from "./listingFinality.js";
import type { RigCreateCheck } from "./types.js";

/** A read failure costs one block read, but is not evidence that a CREATE was omitted. */
export function rigBlockReader(limit: number, read: (number: number) => Promise<ConfirmedBlock | null>) {
  const blocks = new Map<number, ConfirmedBlock | null>();
  const failed = new Map<number, string>();

  async function check({ blockNumber, retry }: RigCreateCheck): Promise<string | undefined> {
    if (!blocks.has(blockNumber) && !failed.has(blockNumber)) {
      if (blocks.size + failed.size >= limit) {
        return `rig listing CREATE block verification exceeded ${limit} block reads`;
      }
      try {
        blocks.set(blockNumber, await read(blockNumber));
      } catch (error) {
        failed.set(blockNumber, `rig listing CREATE block ${blockNumber} could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`);
      }
    }
    // Rotate older omissions, but stop the scan at any first check of an unread block.
    if (!retry) return failed.get(blockNumber);
  }

  return { blocks, check };
}
