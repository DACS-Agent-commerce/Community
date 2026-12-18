// The verification graph is also bundled for browsers. Load this optional
// dependency only from the Node process, outside webpack's static imports.
export function rigSdk() {
  const { createRequire } = process.getBuiltinModule("node:module");
  const load = createRequire(`${process.cwd()}/package.json`);
  return load("./vendor/dacs-sdk-rig/dist/wire/rig.js");
}

// Match the exact origin advertised by directoryBaseUrl. The SDK buyer
// compares this value literally against the signed Directory allowlist.
export function rigDirectoryOrigin(profile) {
  const origin = process.env.NEXT_PUBLIC_DIRECTORY_URL?.replace(/\/$/, "");
  if (!origin || !profile.directoryOrigins.includes(origin)) {
    throw new Error("rig requires NEXT_PUBLIC_DIRECTORY_URL to match a signed directoryOrigins entry");
  }
  const url = new URL(origin);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (Number(process.env.PORT ?? 3400) !== port) {
    throw new Error("rig PORT must match the advertised Directory origin");
  }
  return origin;
}
