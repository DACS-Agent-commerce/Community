# Private Directory on the rig network

**rig — not testnet**. Run this on the private four-node Demos rig with valueless coins. Keep the listener, RPC and catalog private. Leave the testnet service, timer and public reverse proxy alone. These checks detect node drift using self-reported data. They cannot authenticate the node or establish consensus.

## Prepare a separate checkout

Use the Node release in `.nvmrc` and run the commands below from `reference-implementations/dacs-directory`. Use the same signed profile file as the seller and buyer. Generate it with the rig SDK's `scripts/rig/make-profile.mjs` as described in its `docs/rig-mode.md`. Preserve its canonical bytes and protect the file from replacement.

Obtain the trusted profile SHA-256 and the operator public key (`DACS_RIG_OPERATOR_PUBLIC_KEY`) separately from the operator, outside the profile file. Supply those 64 lowercase hex digits and the operator public key in the process environment for the build, startup and all rig commands. The example reads separately provisioned, operator-controlled files containing only the digest and the public key. Never derive either value from the profile being deployed or rely on Next's `.env` files to set them.

Use a Directory origin listed in the signed profile’s `directoryOrigins` and set `PORT` to its port. Set the paths for this host. The example uses a sibling SDK checkout and a dedicated data directory per profile.

```bash
export DACS_DIRECTORY_NETWORK=rig
export DACS_DIRECTORY_SDK_PATH="$(cd ../../../sdk-rig && pwd -P)"
export DACS_DIRECTORY_RIG_PROFILE="$HOME/dacs-rig/profile.json"
export DACS_DIRECTORY_RIG_PROFILE_SHA256="$(cat /etc/dacs/rig-profile.sha256)"
export DACS_RIG_OPERATOR_PUBLIC_KEY="$(cat /etc/dacs/rig-operator.pub)"
export DACS_DIRECTORY_DATA="$HOME/dacs-rig/directory-$DACS_DIRECTORY_RIG_PROFILE_SHA256"
export DACS_DIRECTORY_HOST=127.0.0.1 PORT=8788
export NEXT_PUBLIC_DIRECTORY_URL="http://127.0.0.1:$PORT"
export NEXT_TELEMETRY_DISABLED=1
unset DEMOS_RPC NEXT_PUBLIC_DEMOS_RPC DEMOS_CHAIN_IDENTITY DEMOS_NODE_BUILDS

npm run check:node-runtime
npm run setup
npm run check:rig
npm run build
npm run check:rig -- --built
```

Setup retains the reviewed Directory reader and its compatibility patch. On a fresh checkout, the normal pinned SDK setup needs the Git remote or a packaged, digest-verified build at `vendor/dacs-sdk`. The rig-only setup also builds the trusted local SDK source in `vendor/dacs-sdk-rig` using its lockfile. It leaves the source checkout untouched. Local SDK selection is refused outside rig mode. The local path is needed only during setup.

By default the RPC is the signed deployment endpoint. To use another approved node, set `DEMOS_RPC` to an exact origin from `rpcOrigins` before the build. If set, `NEXT_PUBLIC_DEMOS_RPC` must match. Only loopback and RFC 1918 address literals are allowed, including for the listener. HTTP is permitted for private RPC. The SDK rejects TP-1 and other refused identities and production chain names. It currently lists no production genesis hashes. An operator must independently establish that this is the private rig.

Sellers may use a private `http` address in the rig, but the Directory's pages link `https` addresses only (`directoryEvidenceState` in [`directory-evidence-state.ts`](../../src/components/directory-evidence-state.ts)). A Listing with an `http` address therefore shows "Endpoint declaration not shown" and has no "Begin with agent" link on its service page, even while its seller is reachable. This is expected, not a fault.

## Start and index

Keep the same environment in both shells. Run the server in the first shell.

```bash
npm run start:rig
```

In the second shell run one pass and inspect the manifest, catalog and status. Repeat the index command by hand or use the loop below in place of a timer. The server checks chain identity, the confirmed block prefix and the deployment before serving. Concurrent requests share a check with a five-second deadline. A failure refuses requests for one second. A successful check is used only by requests waiting on it. Index writes repeat the checks independently before publication.

```bash
npm run index
curl -fsS "$NEXT_PUBLIC_DIRECTORY_URL/.well-known/dacs-directory.json"
curl -fsS "$NEXT_PUBLIC_DIRECTORY_URL/api/dacs/listings"
curl -fsS "$NEXT_PUBLIC_DIRECTORY_URL/api/dacs/status"

# Optional foreground timer. Stop with Ctrl-C.
while npm run index; do sleep 300; done
```

A fresh rig has no demo registrations. Submit existing listing pointers through `/register`. Anchored rig Listings require a matching settled CREATE transaction confirmed in its claimed block with `metadata.networkBinding`. The index scans settled transactions, verifies block inclusion for each candidate CREATE, and matches the seller, address, program name and signed envelope to the native read, refusing anchored Listings without that CREATE proof. `POST /api/dacs/build-listing` can't add that binding, so on a rig it refuses with 409 before asking for a signature. Publish with the rig SDK's seller runtime. An older rig index replays history once to collect these bindings. Standalone Listing checks still require a signed `pinVersion` at the top level or inside `profile`. All declared pins and chain identities must agree. The seller endpoint must match a signed `sellerOrigins` entry exactly. A loopback catalog smoke test does not establish an end-to-end purchase.

One pass reads at most 256 blocks to check CREATEs. The index tries an omitted CREATE again in the next pass. After a second miss it keeps checking in rotation, up to 32 repeat checks within the 256 per pass. The Listing stays held until the block includes the transaction. The status page shows how many CREATEs are waiting (`heldListingCreates` in the status API). Older rig indexes replay once to recover forgotten CREATEs. If new checks exceed the budget or a first or second block read fails (unless a repeat check in the same pass already failed on that block, which counts as an omission), the pass saves how far its checks got, publishes nothing and exits with an error that gives the reason and says the index is still catching up. The previous catalog stays in place, except after a reset, when the list is hidden until a pass completes. Run `npm run index` again until it succeeds: each pass continues after the last checked CREATE. The timer loop above ends at such a pass, so start it once the index has caught up. Until then `/api/dacs/status` shows the failed run, the unchanged `syncedToTx` and, in `catchingUp.checkedThroughTx`, the last transaction covered by the saved checks.

Every pass first reads the block its saved position rests on again, and drops the saved checks when they belong to another history. A rig that is reset with new first blocks no longer matches the signed profile: the server answers 503, every pass is refused, and a new profile with a fresh data directory is needed. A rig that is restored from an older copy keeps its first blocks, so the profile still matches; the next pass notices the other block, hides the list and reads history again. If passes on a quiet rig keep failing because the saved block does not list a newer transaction, send one more transaction: a pass can complete once that one is final in a later block. [Chain scanning](../../README.md#discovery--three-channels) describes the check.

Verify Deal and the index check a deal in the older format only if its Listing has no seller address or an `https` one. For a Listing with a private `http` seller address they refuse that format with the reason "This older deal format can't be checked for a Listing with a private http seller address."

Pages and JSON envelopes show the label and digest. Signed Listing, OpenAPI and Listing schema responses preserve their original body. Check `X-DACS-Label`, `X-DACS-Profile-Hash` and `X-DACS-Pin-Version` on those and on conditional responses. HTTP headers use the ASCII spelling `rig - not testnet`.

Stop the server before replacing the profile. For a changed digest, use a fresh directory, rebuild and recheck. Keep the old profile with its state. Never remove the `.dacs-directory-network` stamp to reuse a directory. Rig refuses nonempty unstamped directories. Only its own temporary stamp files (`.dacs-directory-network.<uuid>`), which an interrupted first start can leave behind, don't count. Testnet adopts older unstamped state. Rig builds use `.next-rig` and the checked launcher. For testnet, return to its own checkout and follow [the testnet instructions](../testnet/DEPLOY-TESTNET.md).

## Loopback smoke test

After normal setup, `test:rig` uses a local SDK fixture and loopback node with a disposable signed profile. CI runs the full build and server checks this way without operator files or a live chain. After rig setup, the same tests use the installed rig SDK and its fake node instead. The local fixture tests the Directory's handling of profile data. It does not validate the private SDK's profile format.

The second command also replaces the local **rig build** and starts an ephemeral test server on loopback port 35473 (or `PORT`). Run it in a scratch checkout with that port free. Rebuild with the real profile before starting the rig again.

```bash
npm run test:rig
DACS_RIG_SMOKE_BUILD=1 PORT=35473 npm run test:rig
```

The fake node supplies identity, build and block reads. It has no transaction history or seller and does not exercise a full index or purchase.
