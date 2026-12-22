import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Model only the Directory's SDK boundary. All RPC responses are local and
// mutable so the same drift checks run here and with the private SDK fixture.
export async function fakeNode(t, { directoryOrigins }) {
  const chain = { chainId: "directory-fixture", genesisHash: "1".repeat(64), genesisDataHash: "2".repeat(64) };
  const first = { number: 1, status: "confirmed", hash: "3".repeat(64), content: { previousHash: chain.genesisHash } };
  const second = { number: 2, status: "confirmed", hash: "4".repeat(64), content: { previousHash: first.hash } };
  const nodeVersion = { commit: "5".repeat(40), dirty: false, version: "fixture", artifactSha256: "6".repeat(64) };
  const info = { chainId: 7, nodeVersion };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const [call] = JSON.parse(body).params;
    const response = call.message === "getChainIdentity" ? chain
      : call.message === "getNetworkInfo" ? info
      : call.message === "getBlockByNumber" ? [null, first, second][call.data.blockNumber] : null;
    res.end(JSON.stringify({ result: response ? 200 : 400, response }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const rpc = "http://127.0.0.1:" + server.address().port;
  const payload = {
    chain, blockTwoHash: second.hash, signatureChainId: info.chainId,
    rpcOrigins: [rpc], sellerOrigins: ["http://127.0.0.1:8787"], directoryOrigins,
    deployment: { payload: { ...nodeVersion, reportedVersion: nodeVersion.version, endpoint: rpc + "/" } },
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const bytes = JSON.stringify({
    payload, publicKey: publicKey.export({ type: "spki", format: "pem" }),
    signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString("base64"),
  });
  const hash = createHash("sha256").update(bytes).digest("hex");
  const dir = await mkdtemp(join(tmpdir(), "directory-rig-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "profile.json");
  await writeFile(out, bytes);
  return { chain, info, second, options: { rpc, out }, hash };
}
