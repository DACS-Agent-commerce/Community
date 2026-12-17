// The verification graph is also bundled for browsers. Load this optional
// dependency only from the Node process, outside webpack's static imports.
export function rigSdk() {
  const { createRequire } = process.getBuiltinModule("node:module");
  const load = createRequire(`${process.cwd()}/package.json`);
  return load("./vendor/dacs-sdk-rig/dist/wire/rig.js");
}
