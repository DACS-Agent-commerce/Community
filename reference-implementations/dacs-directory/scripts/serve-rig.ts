import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import next from "next";
import { rigRequestCheck } from "./rig-request-check.js";
import { checkRigNode, checkRigStartup } from "./rig-startup.js";

if (process.argv.length !== 2) throw new Error("use DACS_DIRECTORY_HOST and PORT, no command line overrides");
const port = Number(process.env.PORT ?? 3400);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid PORT");
const rig = await checkRigStartup(true);
const app = next({ dev: false, hostname: rig.host, port });
await app.prepare();
// Import next/server only after Next has installed its request context.
const { networkHeaders } = await import("../src/catalog/networkResponse.js");
const handle = app.getRequestHandler();
const checkRequest = rigRequestCheck(() => checkRigNode(5_000));

async function serve(req: IncomingMessage, res: ServerResponse) {
  for (const [name, value] of Object.entries(networkHeaders())) res.setHeader(name, value);
  // Refuse to serve even a cached page or an unindexed artifact after drift.
  if (!req.url?.startsWith("/_next/static/")) await checkRequest();
  await handle(req, res);
}

createServer((req, res) => {
  serve(req, res).catch(() => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "rig unavailable", networkProfile: rig.stamp }));
  });
}).listen(port, rig.host, () => console.log(`Listening on ${rig.host} port ${port}`));
