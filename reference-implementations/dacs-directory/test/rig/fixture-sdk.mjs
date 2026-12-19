import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

// Preloaded in fixture subprocesses only, including Next's build workers.
// Never install a test module under vendor/ or select it in production code.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./vendor/dacs-sdk-rig/dist/wire/rig.js") {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

export function loadRigProfile(path) {
  const bytes = readFileSync(path, "utf8");
  const document = JSON.parse(bytes);
  const { payload, publicKey, signature } = document;
  if (bytes !== JSON.stringify(document) ||
      !verify(null, Buffer.from(JSON.stringify(payload)), publicKey, Buffer.from(signature, "base64"))) {
    throw new Error("rig_profile_invalid");
  }
  const hash = createHash("sha256").update(bytes).digest("hex");
  return { ...payload, hash, record: { pinVersion: "rig/" + hash, chainIdentity: payload.chain.genesisHash } };
}

export function privateRpcOrigin(origin) {
  if (!URL.canParse(origin)) return false;
  const host = new URL(origin).hostname;
  return host === "[::1]" || /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host);
}
