import { canonicalize, contentHash, sha256Hex } from "./canonical.js";
import { deriveStorageAddress, type AnchorRecord } from "./chain.js";
import type { directoryRig } from "./rig.js";

type Rig = NonNullable<ReturnType<typeof directoryRig>>;
type Pin = Pick<Rig["stamp"], "pinVersion" | "chainIdentity">;
const object = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;

// Bind the exact signed envelope, its native coordinates and the selected
// profile. A later WRITE, a copy at another locator or a changed owner cannot
// inherit the CREATE. Never take the network binding from the Listing itself.
function fingerprint(pin: Pin, address: string, record: AnchorRecord): string | null {
  const { owner, programName, data } = record;
  if (record.storageAddress !== undefined && record.storageAddress !== address) return null;
  if (typeof owner !== "string" || !/^(0x)?[0-9a-f]{64}$/i.test(owner) || typeof programName !== "string") return null;
  const claim = "did:demos:agent:" + owner.toLowerCase().replace(/^0x/, "");
  if (object(data.signature)?.signer !== claim || object(object(data.seller)?.identity)?.presentedBy !== claim) return null;
  return sha256Hex(canonicalize([pin.pinVersion, pin.chainIdentity, address, programName, claim, data]));
}

/** Only called for a confirmed, settled, whole-value storage transaction from the scan. */
export function listingCreateProof(rig: Rig, address: string, envelope: Record<string, unknown>): string | null {
  const write = object(Array.isArray(envelope.data) && envelope.data[1]);
  const data = object(write?.data);
  const metadata = object(write?.metadata);
  const binding = object(metadata?.networkBinding);
  if (!write || write.operation !== "CREATE_STORAGE_PROGRAM" || write.storageAddress !== address ||
      !data || data.dacsVersion !== "1" || metadata?.artifactKind !== "Listing" || !binding) return null;
  const { network, chainIdentity, pinVersion, endpoint, transportAuthority, bindingVersion } = binding;
  if (bindingVersion !== "dacs-demos-network-binding/v1" || network !== "demos-testnet" ||
      pinVersion !== rig.stamp.pinVersion || chainIdentity !== rig.stamp.chainIdentity ||
      !rig.profile.rpcOrigins.some(origin => endpoint === origin + "/") ||
      transportAuthority !== "dacs-seller-tp1-node" ||
      binding.bindingId !== sha256Hex(JSON.stringify([bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority]))) return null;
  const nonce = typeof envelope.nonce === "string" && /^\d{1,15}$/.test(envelope.nonce) ? Number(envelope.nonce) : envelope.nonce;
  if (typeof envelope.from !== "string" || typeof write.programName !== "string" || typeof write.salt !== "string" ||
      !Number.isSafeInteger(nonce)) return null;
  try {
    if (deriveStorageAddress(envelope.from, write.programName, Number(nonce), write.salt) !== address) return null;
    if (metadata.contentHash !== contentHash(data) || metadata.envelopeHash !== sha256Hex(canonicalize(data))) return null;
    const digest = fingerprint(rig.stamp, address, { owner: envelope.from, programName: write.programName, data });
    return digest && digest + "." + sha256Hex(canonicalize(metadata));
  } catch { return null; }
}

export function matchesListingCreate(pin: Pin, address: string, record: AnchorRecord, proof: string): boolean {
  try {
    if (typeof proof !== "string" || !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(proof)) return false;
    const [digest, metadataHash] = proof.split(".");
    // Some native reads omit metadata. Authority always comes from the
    // transaction, and any metadata returned by the node must match it.
    return fingerprint(pin, address, record) === digest &&
      (record.metadata === undefined || sha256Hex(canonicalize(record.metadata)) === metadataHash);
  } catch { return false; }
}
