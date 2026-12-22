#!/usr/bin/env bash
# Build the optional server-side rig entry point beside the reviewed browser
# and catalog SDK. Never patch, install into or execute a build in the input.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${DACS_DIRECTORY_NETWORK:-} != rig || -z ${DACS_DIRECTORY_SDK_PATH:-} ]]; then
  echo "local SDK setup requires rig mode and DACS_DIRECTORY_SDK_PATH" >&2
  exit 1
fi
source_dir=$(cd "$DACS_DIRECTORY_SDK_PATH" && pwd -P)
dest=vendor/dacs-sdk-rig
stage=$(mktemp -d vendor/.rig-sdk.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
(
  cd "$source_dir"
  # Only build inputs and the SDK's loopback smoke fixture. In particular,
  # never import a checkout's dependencies, built output or operator files.
  fixture=()
  if [[ -f scripts/rig/make-profile.mjs && -f test/rig/fake-node.mjs ]]; then
    fixture=(scripts/rig/make-profile.mjs test/rig/fake-node.mjs)
  fi
  tar -cf - src package.json package-lock.json tsconfig.json tsconfig.build.json \
    packages/*/package.json "${fixture[@]}"
) | tar -xf - -C "$stage"
(
  cd "$stage"
  npm ci --prefer-offline --no-audit --no-fund
  npm run build
  node --input-type=module -e '
    import { loadRigProfile, privateRpcOrigin } from "@kynesyslabs/dacs/rig";
    if (typeof loadRigProfile !== "function" || typeof privateRpcOrigin !== "function") process.exit(1)'
)
if [[ -e "$dest" ]]; then
  [[ -f "$dest/.directory-rig-sdk" && ! -L "$dest" && "$source_dir" != "$PWD/$dest" ]] ||
    { echo "refusing to replace existing SDK input" >&2; exit 1; }
  mv "$dest" "$stage.previous"
fi
touch "$stage/.directory-rig-sdk"
mv "$stage" "$dest"
rm -rf "$stage.previous"
