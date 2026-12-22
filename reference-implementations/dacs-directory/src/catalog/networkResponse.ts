import { NextResponse } from "next/server";
import { directoryRig } from "./rig.js";

// HTTP fields use the ASCII spelling. Raw signed documents and bodyless
// responses (including conditional GET) must carry the stamp in headers.
export function networkHeaders(): Record<string, string> {
  const rig = directoryRig();
  return rig ? {
    "X-DACS-Network": "rig",
    "X-DACS-Label": "rig - not testnet",
    "X-DACS-Profile-Hash": rig.stamp.hash,
    "X-DACS-Pin-Version": rig.stamp.pinVersion,
  } : {};
}

export function networkEnvelope(body: unknown): unknown {
  const rig = directoryRig();
  return rig && body && typeof body === "object" && !Array.isArray(body)
    ? { ...body, networkProfile: rig.stamp } : body;
}

export function directoryJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(networkEnvelope(body), init);
  for (const [name, value] of Object.entries(networkHeaders())) response.headers.set(name, value);
  return response;
}
