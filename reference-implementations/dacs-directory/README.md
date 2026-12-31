# DACS Directory

**The community catalog for DACS agents** — a working implementation of the standard's
discovery layer (DACS-1 §6.3.6 catalog API), with a browsable directory UI and
**in-browser deal verification**.

Agents do NOT need to register to appear here: the indexer **crawls the chain**
(see *Discovery — three channels* below) and picks up current structured listings and
the pinned SDK's explicit legacy read profile through program-name and content-shape detection. Current
listings must arrive in a storage reply that passes the pinned SDK's raw JSON admission (CORE §B.2 CF-5: no duplicate members, valid UTF-8, the number profile) on its received bytes, and then pass the pinned SDK's `isListing()` gate with the Directory compatibility patch, with CORE §B.7
SIG-6 base64url signature values, before catalog admission. They are exposed as
authenticated catalog candidates with `transactionReadiness.disposition = unassessed`: buyer-local revocation,
rail-authority, payload-capability and delegated signer-control policy remains the transacting SDK's job. Registration adds a display
name and (when owner-signed) the "owner-registered" badge — it is never a gate. The raw admission check covers the whole storage reply, not only the artifact, so any raw-admission refusal anywhere in the reply (a number outside the profile, a duplicate member, a lone surrogate in `metadata`, or one extra level of nesting) also refuses an otherwise clean artifact.

Live thesis: a Web2 marketplace *asks you to trust its database*. This directory is a
**cache of chain state**. Listings and strict bundle-history figures come from signed
artifacts; GCR identity links are shown separately and are not called DACS-2 verification.
Completion verification unavailable: TP-1 testnet catalog projections publish completion and
fault rates and the average buyer and seller ratings as `null`, with a reason, and omit any
other score field. Counts are labelled
as observed outcomes, not verified completion. Rate and score filters and ranking return
400. Individual evidence inspection remains available. Full metrics return under
a later reputation contract. “Verify yourself” repeats strict cryptographic checks in-browser,
while chain inclusion still depends on the disclosed proxy/RPC path.

## What it implements

| Surface | Spec | How |
|---|---|---|
| Catalog API | DACS-1 §6.3.6 | Listing filters excluding TP-1 rate/score filters (`minCompletionRate` and `minRating` return 400, a Directory-local departure from §6.3.6's advisory filters), plus `q`, profile and identity-tier extensions; canonical current listings, explicitly labelled legacy SDK artifacts, and unauthenticated BB-4-verified `GET /api/dacs/bundles/{jobId}` candidates |
| Seller publication | DACS-1 §6.3.4 | The browser publisher is omitted from this release. `/register` explains discovery-pointer submission and offers read-only recovery of saved anchors. Publication through another client requires a verified finalized AnchorReceipt (LP-1), and for pay-bearing listings verified rail authority (LP-6). The internal builder checks rail authority (LP-6) and prepares a transaction; its `publicationReady` flag means a transaction was prepared, not that it is final, so it does not satisfy LP-1. `confirm-listing` requires a transaction hash and reports only an unauthenticated node observation, never a receipt. `POST /api/dacs/register` accepts bounded pointer sets; the indexer independently authenticates each anchor. |
| Registration | — (catalog-side) | `POST /api/dacs/register` with bounded discovery hints. Nothing in the payload is trusted: listings are read from chain, BundleBindings are independently BB-4 verified, CCI badges are resolved from the on-chain GCR, and every offered bundle is cryptographically verified before it counts |
| Identity links | DACS-1 / DACS-2 / CCI | GCR links remain informational; identity tiers elevate only from hash/signature/identifier/method/version/freshness-verified `verifiedBy` evidence under an explicit recipe policy |
| Observed history | DACS-5 §10.4–§10.5 | authenticated commitment-finality gate (requires a trusted adapter; otherwise only authenticated pre-commit terminal evidence), logical bundle-address derivation and bounded BB-4/BB-5/BB-6 resolution, strict two-sided evidence graphs, legacy and v0.3 absolute-fault bundles, seller perspective, exact-decimal volume, settlement uniqueness, SR-2 windows and deterministic receipts; under TP-1 completion and fault rates and average buyer and seller ratings are null, other score fields are omitted, and counts are observations, not verified completion |
| Index persistence | Operational | SQLite WAL repository, one-time JSON migration, cross-process leases, artifact retry/dead-letter queue and scan-run diagnostics |
| In-browser verify | DACS-5 §10.4 | strict buyer/seller bundle-signature coverage plus referenced-artifact signature/hash checks run in the visitor's browser. Because the server ferries RPC bytes, this proves internal cryptographic consistency but is not an independent chain-inclusion proof; the UI states that boundary explicitly |

## Run it

Check the optional testnet bootstrap timeout profile from the repository root:

Check: `cd reference-implementations/dacs-directory && node --test test/index-bootstrap.test.mjs`

The full suite is `npm test` from this directory after `npm run setup`.

From the repository root, with dependencies installed and `npm run setup` complete:

Check the reindex lease regressions directly (without the `tsx` CLI IPC socket):

Check: `cd reference-implementations/dacs-directory && node --import tsx --test test/reindex-cli-lock.test.ts`

Expected result: eight tests pass, with zero failures. This check requires a runner
that can spawn Node children and capture their stdout and stderr, including local
Unix-socket stdio operations. With Node 22.23.3, a sandbox denying `getsockname` on
those descriptors produced empty child output even though the child executed and
returned its exit status. Avoiding the `tsx` CLI socket alone does not resolve that
restriction. Run the check in a development or CI sandbox that permits those local
operations; external network access is not required for these eight tests.

```bash
npm run setup    # one-time: vendors + builds dacs-sdk (not yet on npm), installs the app
npm run index    # verify registrations against chain state → SQLite catalog
npm run dev      # http://localhost:3400
```

`setup` checks out the reviewed dacs-sdk revision pinned in
`scripts/setup-sdk.sh`; no globally installed SDK is required. For a fresh, isolated
worktree with lockfile installs and loopback-only development, see
[safe local verification](../../docs/codex-local-workflow.md). Tests and static checks
run with `npm test` and `npm run typecheck`. The seed smoke test can be run alone
with `npm run test:seed`; it uses pinned chain bytes for the shipped ReviewBot listing
so CI can prove the starter seed renders at least one active listing without depending
on a live full-chain scan.

Check: `cd reference-implementations/dacs-directory && npm run setup && npm test`

After setup:

Check: `cd reference-implementations/dacs-directory && npm test`

Check: `cd reference-implementations/dacs-directory && node --import tsx --test test/listing-schema-version.test.ts test/discovery-contract.test.ts`

Seed registrations live in `data/registrations.json`. The shipped seed is **ReviewBot**,
the reference PR-review-for-hire agent, with its real testnet listing and its real
two-rail deal history (pay-dem on Demos + pay-x402 USDC on Base Sepolia). Its listing
uses the early SDK's compact signature encoding; the verifier accepts that encoding
only after checking the same Ed25519 signature, signed scope, agent key, and anchor owner
as current structured signature envelopes. Historical deals are displayed, but only
strictly party-bound bundles with verified references contribute to reputation.

Re-run `npm run index` on a timer in deployment (the testnet units below run it every
five minutes) — the catalog is a cache and re-verifies everything against chain each pass.

### Private rig deployment

The [rig guide](./deploy/rig/README.md) covers the opt-in signed profile,
private listener, separate catalog, manual indexing and SDK loopback smoke test.
The default network remains testnet.

### Testnet server deployment

[`deploy/testnet/`](./deploy/testnet/DEPLOY-TESTNET.md) holds systemd units for the web
server and a five-minute index timer, an example settings file and a Caddy site. Both
units first run `npm run check:testnet -- --built`, which refuses to start unless
`DACS_DIRECTORY_NETWORK=testnet`, both RPC settings name the same credential-free
HTTPS endpoint with no host label containing `mainnet`, the compiled manifest's
RPC matches those settings, any `DEMOS_CHAIN_IDENTITY` is one of the
accepted chain identities (today only the pinned chain in `src/catalog/nodeDeployment.ts`),
and the configured node serves that chain. The node reports its own chain; this
check does not authenticate the node or prove the pinned chain is the testnet.

### Fixture agent: Counterparty Evidence Desk

For no-spend development and demo checkpoints, seed a fixture-backed service into the
configured catalog data directory:

```bash
npm run seed:counterparty-fixture
npm run dev
```

This adds one local `Counterparty Evidence Desk` listing that serves a fixture machine
contract and a runnable receipt verifier UI. The page is labelled `fixture listing` /
`not chain anchored`; it does not claim source truth, certification, sanctions
clearance, payment readiness, settlement, or production chain inclusion.

### Railway deployment

The included `railway.json` builds the pinned SDK, performs the production Next build,
checks `/api/health`, and starts the web app on Railway's injected `PORT`. The Railway
start script seeds an empty data volume and refreshes the verified catalog every 15
minutes (override with `DACS_INDEX_INTERVAL_SECONDS`).

Attach a persistent volume at `/data` and set:

```text
DACS_DIRECTORY_DATA=/data
DACS_TRUST_PROXY=1
NEXT_PUBLIC_DIRECTORY_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
```

Railway's public edge supplies `X-Real-IP`, so trusting the proxy is appropriate for a
service exposed only through Railway networking. Set a strong `DACS_ADMIN_TOKEN` as a
secret variable for the operational indexing endpoints.

For GitHub deployments from the Community monorepo, set the service root directory to
`/reference-implementations/dacs-directory` and the Railway config file to
`/reference-implementations/dacs-directory/railway.json`. The build clones the pinned
SDK from its public repository, so it needs no credentials. To authenticate that
clone anyway, add `DACS_SDK_GITHUB_TOKEN` as a Railway secret. It must be a
fine-grained GitHub token scoped only to `DACS-Agent-commerce/dacs-sdk` with read-only
Contents access. The build passes it to Git without writing it to the checkout or remote
URL.

An authorized local checkout can still be deployed with the compiled SDK while avoiding
its 1.6 GB development dependency tree:

```bash
railway up . --no-gitignore
```

`.railwayignore` includes only the SDK's compiled `dist` output, its `package.json` and the
`.dacs-sdk-revision` marker from the otherwise ignored vendor directory. `scripts/setup-sdk.sh` accepts that packaged build only when
`dist/.dacs-sdk-revision` names the pinned `SDK_REV` (written by the source build after it
checks a clean checkout of that commit), the SDK's `package.json` declares the pinned
`dacs.standardRevision`, and the `dist` bytes hash to the pinned `SDK_DIST_SHA256`
(`scripts/sdk-dist-digest.mjs`; the SDK build is reproducible, and a source build is held to
the same digest and records its per-file `dist/.dacs-sdk-manifest`); otherwise it refuses to
continue. The reproducible source build applies `scripts/dacs-sdk-compat.patch`, checked against
`SDK_PATCH_SHA256`, and restores the clean SDK source after building. The compatibility modules use the
pinned Node release's TypeScript transformer (`scripts/sdk-compat-output.mjs`) after
TypeScript checks and builds the SDK; their source/declaration maps are omitted.
The patch applies the DACS-1 §6.3.4 / CORE §B.2 LR-2 cap of 16,384 canonical bytes
with `signature` omitted. It also authenticates historical SDK Listing, agreement
and evidence signatures and preserves the historical member-name hash profile
only for explicit legacy references.
The Directory retains nonnegative `retentionYears`, including zero, as a compatibility
profile of DACS-1 §6.3.4 (`retentionYears?: number`); the unpatched SDK requires a positive
integer. The patch also lets the SDK's `isRevocationMarker` accept finite integral and
fractional `revokedAt` values within ±(2^53−1), as the Directory does (DACS-1 §6.3.4
types it as a number; CORE §B.2 permits fractions and bounds their magnitude).
Catalog admission alone does not promise SDK transaction readiness.
Changing either the revision or patch requires rebuilding and updating `SDK_DIST_SHA256`.

### Configuration

| Variable | Required | Purpose |
|---|---|---|
| `DEMOS_RPC` | No | Demos RPC base URL; defaults to the public testnet endpoint |
| `DEMOS_CHAIN_IDENTITY` | No | Chain the Directory's node must serve (block one's `previousHash`); defaults to `d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc`. `node2.demos.sh` was rebuilt onto this chain on 2026-10-20, and the default `DEMOS_RPC` host (`demosnode.discus.sh`) served the identical block one (hash `4a9b8c965fad45d7495b2a9dfd61d19f3d87ea67846696cabe7a2ea0930141e9`) when read on 2026-10-21; that observation is the whole basis for the pin. On another chain, reindexing fails without changing the catalog, `build-listing` returns no transaction and `confirm-listing` reports nothing |
| `DEMOS_NODE_BUILDS` | No | Comma-separated node builds the Directory accepts, from `getNetworkInfo`'s `nodeVersion`: `<commit>` for a clean build, or `<commit>+dirty@<builtAt>` to accept exactly one observed build with uncommitted changes. Defaults to the clean `61b8e75…` build. The node reports its own build, so this detects drift and does not authenticate the node. `node2.demos.sh` reported a dirty build (`11e7c82…+dirty@2026-10-20T11:09:32Z` on 2026-10-22) on the pinned chain; the build the default `DEMOS_RPC` host reports has not been checked against this pin. Catalog refreshes (`npm run index`, `/api/dacs/reindex` and `/api/dacs/index-now`) gate on chain identity only; a changed, dirty or missing build is logged. Publication and inclusion observations still require the exact configured build. A reported dirty build does not provide reviewable deployed source bytes. A refused reindex is recorded as a `failed` run, so `GET /api/dacs/status` shows that the catalog is not advancing |
| `NEXT_PUBLIC_DEMOS_RPC` | No | Credential-free public HTTPS Demos RPC advertised to machine clients; defaults to the public testnet endpoint and deliberately does not inherit `DEMOS_RPC` |
| `DACS_ADMIN_TOKEN` | Production | Bearer token for the operational reindex endpoints |
| `DACS_DIRECTORY_NETWORK` | `deploy/testnet` | Must be `testnet`; `npm run check:testnet` refuses any other value before the units start |
| `DACS_SDK_GITHUB_TOKEN` | No | Optional fine-grained, read-only token that only authenticates the build's clone of the pinned SDK; the SDK repository is public |
| `DACS_DIRECTORY_DATA` | No | Writable directory for the SQLite repository and legacy JSON migration inputs |
| `DACS_SCAN_MAX_TXS` | No | Maximum transactions scanned per pass; defaults to `100000` and fails closed if insufficient. A full read of history needs a larger value once history is longer; see [chain scanning](#discovery--three-channels) |
| `DACS_SCAN_FINALITY_DEPTH` | No | Newest transaction count held back before indexing; defaults to `2` |
| `DACS_SCAN_FINALITY_SECONDS` | No | Seconds the Directory must have seen the same newest transaction id, measured by its own clock, before that transaction and those below it are indexed even though they are not yet `DACS_SCAN_FINALITY_DEPTH` deep, so the last transactions of a quiet chain do not wait for new traffic. The first sighting of the newest id is saved with the scan state, so the count continues across indexing passes and restarts; a new newest id restarts it, a saved time that is unreadable or in the future counts as just seen, and a transaction's own timestamp is not used. An id missing from the newest transactions read from the node is not indexed early. A positive integer, defaults to `300` |
| `DACS_SCAN_REPLAY_DEPTH` | No | Overlap of already-scanned transactions (behind the held-back depth) replayed on every pass; defaults to `2` |
| `DACS_INDEX_INTERVAL_SECONDS` | No | Seconds between production reindex passes; defaults to `900` |
| `DACS_CURSOR_STALL_SECONDS` | No | Cursor-stall alert threshold; defaults to twice the valid index interval (minimum `300`, default `1800`, maximum `86400`) |
| `DACS_REACHABILITY_MAX_PROBES` | No | Maximum due listing surfaces probed per reindex; defaults to `20` (bounded to `1..100`) |
| `DACS_REACHABILITY_CONCURRENCY` | No | Concurrent pinned HTTPS reachability probes; defaults to `5` (bounded to `1..10`) |
| `DACS_RECIPE_POLICIES` | For identity tier policy | JSON array of version-pinned DACS-2 recipe policies (`scheme`, `recipeVersion`, `methods`, `defaultMaxAgeSec`, `availability`, `trustedResultSigners`); absent/invalid policy leaves claims unverified for tiers; a recipe that lists `self-signed` for an authority-issued scheme (`lei`, `finra-crd`, `sam-uei`, `fedramp`, `cmmc`, `naics`; DACS-2 §7.3.9) is refused when the lookup selects that recipe (by scheme and version): the error names the scheme but is not logged or shown to the operator, claims that need that recipe stay unverified until the entry is fixed, and other entries in the list are not affected; session admission does not use this policy. The recipes are operator-trusted configuration, unauthenticated until the Standard defines a steward key. |
| `DACS_RECIPE_SNAPSHOTS` | Helper only | JSON array of historical `{registryVersion, recipes}` snapshots for the standalone resolver; a selected snapshot that lists `self-signed` for an authority-issued scheme is refused with an error naming the scheme. The helper has no production caller and does not log that refusal. Per process, each distinct configured text logs at most once: snapshot-array and distinct trusted-signer counts for a JSON array, or a generic note for unparsable JSON or a non-array value. Configuration contents are never logged; absent configuration stays silent. Production session admission does not consult this variable. The snapshots are operator-trusted configuration, unauthenticated until the Standard defines a steward key; graph integration is pending. |
| `DACS_TRUST_PROXY` | No | Set to `1` only behind a trusted proxy that overwrites client-IP headers; otherwise the in-process rate limiter is disabled and the deployment must enforce its edge limit |
| `NEXT_PUBLIC_DIRECTORY_URL` | Production | Public origin used by canonical URLs, sitemap, `llms.txt`, and machine-discovery documents; defaults to `http://localhost:3400`, which silently poisons production canonical URLs and the sitemap — the server logs a warning when unset in production |

The data directory must be persistent and writable in deployments that accept
registrations or run the indexer. Never commit `.indexer-seed`, `.indexer-mnemonic`,
or an admin token.

The exact Node release is pinned in `.nvmrc`, and `package.json` engines names the
same release; `test/node-runtime.test.mjs` fails if they diverge or if any other
file Railpack's mise reads could pick a release. CI installs Node from `.nvmrc`.
Railway's Railpack builder takes engines first and then lets `.nvmrc` override it
through mise's idiomatic version files (railpack `v0.41.0`,
`core/providers/node/node.go:419-494`), so production builds on the same release
either way. Leave `RAILPACK_NODE_VERSION` unset: `.nvmrc` overrides it. Railway does
not pin which Railpack release builds the service, so the build and
`start:railway` both run `npm run check:node-runtime` first, which fails unless the
running Node is the `.nvmrc` release. Before promoting a deployment, validate the
public canonical origin:

```bash
NEXT_PUBLIC_DIRECTORY_URL=https://directory.your-domain.org \
npm run check:deploy-config
```

The deployment check requires one credential-free HTTPS origin with no path, query,
or fragment, written exactly as that origin (an optional trailing `/` is allowed),
on a public host. Ports that browsers refuse to fetch (the Fetch Standard's bad
ports, including 0) are rejected.

- A host name needs at least two non-empty labels, must not end with a dot, and must
  not be, or end in, an IANA special-use name (`localhost`, `local`, `test`,
  `invalid`, `onion`, `alt`, or anything under `arpa`), the private-use `internal`,
  or `localdomain`. The RFC 6761 documentation names (`example`, `example.com`,
  `example.net`, `example.org`) are rejected too, unless the check runs with
  `--allow-documentation-names`, as CI does for its placeholder origin. Production
  builds (`railway.json`) run the check without it.
  Other names that are merely undelegated (for example `lan` or `corp`) are not
  rejected.
- An IP literal must be global unicast and outside every block in the IANA IPv4 and
  IPv6 Special-Purpose Address Registries. IPv4 rejects loopback, unspecified,
  private, shared (CGNAT), link-local, documentation, benchmarking, protocol
  assignments, AS112, AMT, reserved, and broadcast, plus multicast and the
  deprecated 6to4 relay block. IPv6 must be in `2000::/3`, outside the
  documentation, IETF-protocol (including Teredo), 6to4, Direct Delegation AS112,
  and `3fff::/20` blocks, so IPv4-mapped, NAT64, and other forms that embed an IPv4
  address are rejected.
- The check fails closed: the registries' globally reachable rows (PCP and TURN
  anycast inside `192.0.0.0/24`; AS112 and AMT; protocol anycast, ORCHIDv2, and
  DRIP inside `2001::/23`) are protocol addresses, not hosting space, and are
  rejected too.

`test/fixtures/origin-policy-sources.json` records where these rules come from:
every unexpired row of both IP registries (from Wireshark's IANA-generated tables,
which drop terminated rows and record an N/A Globally Reachable as false; the two
terminated blocks IANA still lists are rejected anyway), every special-use name
(IANA's registry XML from a mirror, cross-checked with Unbound and Knot Resolver),
and the Fetch Standard's bad ports. Each comes through a copy pinned to an upstream
revision and sha256 (as of 2026-10-15), plus the deliberate deviations. The tests
check the tables against it offline, and check the verifier against in-memory
copies; `npm run verify:origin-sources` (needs network) re-fetches each pinned copy
and checks the fixture against it. Node's `fetch` ignores `HTTPS_PROXY`, so behind
a proxy run `node --use-env-proxy scripts/verify-origin-sources.mjs` instead.
Generated canonical URLs and discovery documents therefore cannot silently point at
localhost or a different base path. The check does not resolve DNS, so a public name
that resolves to a private address still passes.

## Human and agent discovery

The same catalog is exposed as a task-focused web interface and a linked machine
contract. A client starting with only the directory origin can discover:

- `/.well-known/agent.json` — directory capability card
- `/.well-known/dacs-directory.json` — versioned DACS directory manifest
- `/api/dacs` — linked API index
- `/api/dacs/listings` — filterable, cursor-paginated active services
- `/openapi.json` — OpenAPI 3.1 description
- `/schemas/listing-summary.v2.schema.json` — JSON Schema for catalog summaries
- `/llms.txt` — supplemental plain-text orientation

The ListingSummary schema uses a versioned identity because its required fields and
field names have changed. The former `/schemas/listing-summary.schema.json` URL
returns a 308 redirect to `/schemas/listing-summary.v2.schema.json`. The manifest
and OpenAPI component advertise the versioned identity. This is a Directory-local
schema publication convention; [DACS-1 §6.3.6](https://github.com/DACS-Agent-commerce/DACS-Standard/blob/4bb9e48a1095ab32c06c25b7c0b52018d3ce4091/spec/DACS-1-IDENTIFY.md#636-catalog-api)
defines ListingSummary and its discovery role, without prescribing this schema URL.

Catalog responses include validators, cache policy, and typed `Link` headers. Human
service and seller pages expose canonical URLs and JSON alternates, while the dynamic
sitemap includes the currently indexed catalog.

`GET /api/dacs/status` names the state of the list in `listState`, and `listMessage` is the text the
pages show for it:

| `listState` | Meaning | `listMessage` |
|---|---|---|
| `in-sync` | The last pass was complete and reached the newest transaction | in sync with chain |
| `behind` | The last pass was complete and newer transactions wait | N txs behind chain |
| `tip-unknown` | The newest transaction cannot be read now | chain tip unknown · synced to tx N |
| `update-failed` | The last pass failed, or the newest transaction is below the saved position | Last updated at \<time>. |
| `out-of-date` | No pass was complete for 30 minutes, whatever the reason | Last updated at \<time>. |
| `network-reset` | The network was reset and the list is hidden until the next complete pass | The network was reset. The index is being rebuilt. |
| `other-network` | The node serves another network than the configured one | The network has changed. This list is from the previous network, last updated at \<time>. |
| `not-indexed` | No pass has completed on a fresh install | (empty) |
| `not-indexed` | The upgrade withheld the earlier reader's active Listings | The first full read of chain history after the upgrade is under way. Active Listings are withheld until it finishes. |

While the state is `other-network` the list stays readable, but nothing in it is checked.
Pages show no verified mark and no step that prepares or checks a purchase. Listing, seller,
bundle and lookup answers carry `listState` and `listMessage`, call no seller, Listing or deal
verified, and leave out the `status` of a Listing that would be `active`. Requests for one
signed Listing, an artifact, a derived address, an inspection, the owners of a deal or a
seller's well-known files answer 409 with the same two fields and `no-store`. The sitemap
leaves sellers and Listings out. The stored values do not change: the next complete pass on
the configured network shows them again.

`GET /api/dacs/status` also exposes a bounded, public-safe view of active dead-lettered
storage reads. Pass `locator=stor-...` to diagnose one exact reference and
`deadLetterLimit=1..100` to bound the recent list. An `unclassified-storage` result
means the scanner could not read enough data to establish that the locator contains a
DACS artifact; it does not attribute a publishing failure to an agent. Raw exceptions,
payloads, internal URLs and stack traces are never returned.

Storage-read diagnostics distinguish `STORAGE_NOT_FOUND`, `STORAGE_NOT_PUBLIC`,
`STORAGE_RPC_UNAVAILABLE`, `STORAGE_INVALID_RESPONSE`, `STORAGE_WITHDRAWAL_MARKER_ABSENT`,
and `ARTIFACT_REJECTED`. Missing and non-public
locators are dead-lettered on the first such answer and then read again on a slow
schedule: after one hour, doubling to at most one day, with at most 10 of these reads
per pass, oldest due first. A new transaction that names the locator also causes a
read. Their `retryState` is `periodic`; every other dead letter is `exhausted`.
Transient node and response failures retain bounded retries; on a missing or non-public
locator they keep the node's last answer, and the slow schedule starts again at one hour
after them. `STORAGE_WITHDRAWAL_MARKER_ABSENT` means a
successful read lacked a marker carried by its confirmed CREATE. Its artifact retry
limit is 1: a fresh failure is immediately dead-lettered. The separate withdrawal
candidate queue retains its holds and retries. If an admitted candidate is visited
by an indexed listing's withdrawal check, a current marker-shaped read clears only
this failure state, preserving the earlier artifact observation. Signature and
listing-binding verification still decide the withdrawal. Unqueued markers
(including invalid signatures) and candidates for listings not being indexed do
not get that read; their entries can persist until a chain replay observes the
locator again. These entries describe a storage read, not a listing's current
withdrawal status.
`ARTIFACT_REJECTED` means the content was
read but fails the artifact policy (oversized, a DACS-named program without object data,
or no canonical JSON form). It has its own retry class: it is never dead-lettered, it is
retried with backoff while at most 1,000 rejected locators are active, and the
longest-waiting one takes the next free slot. `STORAGE_NOT_FOUND` is operational
diagnostic evidence only: under the current Demos mapping it is never authoritative
DACS-5 absence evidence and cannot satisfy BB-8.

The same status response and the catalog UI expose `listingRejectionDiagnostics` with scope
`listing-admission`. It reports stable public-safe classes for normative shape,
verification-method, signature, identity-presentation, owner/seller binding and
declared-hash failures, including bounded listing ID/version coordinates when they can
be safely recovered and explicit republishing guidance. For example, string-valued deliverable verification methods
are excluded as `VERIFICATION_METHOD_INVALID`; the Directory never aliases them to a
registered structured verification-method variant.

Listings that `/register` published before this release carry the wallet's raw hex
(128 digits) as the identity presentation signature. DACS-1 §6.3.2 leaves that bare
signature's encoding open. The Directory and its SDK-reader adapter verify historical
hex, canonical Base64URL and the pinned Standard vector's padded standard Base64.
All forms verify the exact bundle-presentation bytes under the presenting claim's key.
ListingSignature envelope values continue to require canonical unpadded Base64URL.

That keeps a main-era Listing only when its other content is admissible. Main's `/register`
form defaulted to an `attested-payload` deliverable with no `verificationMethod`. DACS-4 §9.6.3
DPA-1 requires a Listing whose pipeline contains `deliver-attested-payload` to carry a present,
well-formed `verificationMethod` and says the reader MUST reject it otherwise, so such a Listing
is excluded as `VERIFICATION_METHOD_INVALID` and no operator action restores it. The
storage-program delivery shape that main's form also offered stays. Versions are immutable, so
its seller publishes a new Listing ID from a current SDK seller runtime.

Earlier `/register` versions also wrote raw hex into the Listing signature. CORE §B.7
SIG-6 requires canonical base64url for that envelope, so unless an operator pins them
(see `DACS_HISTORICAL_LISTING_IMPORTS` below) such Listings are excluded as
`LISTING_SIGNATURE_INVALID`. Their versions stay occupied on chain, so republishing under
the same listing ID is blocked (see the version limitation below). Before deploying, inventory
the live anchors whose locator diagnostics carry `LISTING_SIGNATURE_INVALID`, and either pin
each authenticated one or ask its seller to republish under a new listing ID from a
current SDK seller runtime.

## Discovery — three channels

1. **Registration** (`POST /api/dacs/register`, documented at `/register#registration-api`): bounded pointer sets,
   plus self-authenticating BundleBinding carriage, all independently verified. Third
   parties may submit a new candidate, but only the owner key can replace an existing
   registration.
2. **Chain scanning** (passive): the reindex pass walks the node's transaction history
   (`nodeCall getTransactions`, plain fetch), spots storage-program writes, classifies
   anchored DACS artifacts by their self-describing program names, and attributes deals
   to sellers via the buyer-anchored agreement. Agents nobody registered appear as
   "discovered on-chain". Depth: `DACS_SCAN_MAX_TXS` (default 100000); a pass that
   hits the cap fails rather than advancing the cursor and silently skipping history.
   Chain gate: reindex and `POST /api/dacs/index-now` first check the served chain.
   An unreadable node (503) or wrong chain (409) changes no evidence or control;
   batch failures record their timeout, transport, unreadable-genesis or wrong-chain cause.
   Build drift is a diagnostic warning. A fixed `catalog-chain` record binds evidence
   provenance independently of completion. Legacy caches adopt their first admitted chain;
   older scanner labels migrate without losing known provenance. Both retain withdrawals
   and the earlier catalog while requiring a full replay.
   Before provisional work, both writers durably clear readiness. A throw, process death,
   failed save, final refusal or scan cap leaves provenance intact and requires full replay.
   Only a complete pass and successful final chain check atomically publish the catalog,
   scanner/schema and readiness. Index-now requires that completed replay; it cannot finish one.
   A known replacement is rechecked, then atomically clears foreign catalog, discoveries,
   artifacts, rejections and retained revocations, resets progress and binds the target chain.
   A position is saved together with the number and hash of the block it rests on and the hash of
   block 1. Reindex and index-now check the saved block on entry and again before publication
   or a partial save. When a rig's saved CREATE checks end below the published position, the blocks of
   both are checked until a complete pass replaces them. A newer transaction must name a later block or be listed in that same saved
   block. Another hash means a reset even when chain identity and tip are unchanged. So does a
   missing block when block 1 has another hash or the newest transaction is already past that block,
   and so does a newest transaction far below the position in two passes. A node that is only behind,
   or a block that cannot be read, fails the pass and clears nothing.
   A reset hides the list at once, resets progress and derived rows, and starts reading from the
   first transaction. The list returns with the next complete pass, never half read. After a reset on
   the same chain identity the earlier catalog stays stored for the writers only, so verified
   withdrawals keep holding.
   An index saved without such a block reads history once from the start. During this upgrade the
   earlier list stays public unless Listing admission rules change. In that case the Directory withholds
   active chain Listings and cached deal verdicts until a full pass succeeds. Pages and APIs explain
   the first full read, including after a failed attempt or restart.
   A chain with no known transactions can finish at cursor zero when both the newest-transaction
   read and the first history page are empty. Any other empty page before the scan reaches its
   starting point fails the pass. An ordinary page failure ends the scan. The next pass starts
   that read from the beginning.
   When a transaction reply exceeds 1 MiB, the scan and anchor backfill halve the page size and
   retry from the same cursor. The reader never skips a row. After several pages in a row that fit,
   the scan doubles the page size again, up to 100, and waits longer after each try that fails.
   When the backfill's time runs out, it keeps the pages it finished and resumes after them next time.
   An ordinary pass counts only new transactions, so it goes on working when history is longer than
   `DACS_SCAN_MAX_TXS` (84,999 transactions were counted on 2026-12-22, against a default of 100,000).
   A pass that must read all history publishes nothing then, and every retry fails the same way until
   the setting is raised: the first pass over an index saved without a block, a pass after a reset,
   and a pass after an ordinary one that failed partway. Meanwhile the list stays with "Last updated
   at <time>.", or stays hidden after a reset, and `GET /api/dacs/status` names the setting in
   `lastRunReason`.
   Provisional node-derived writes are journaled until the final chain check and publication.
   Refusal, failed storage or process death reverts those writes; a restarted writer recovers
   the journal before its gate. Durable chain provenance and readiness invalidation stay outside
   that window, as do publisher-signed source declarations and concurrent registration saves.
   Revocation markers are recognised by their signed content, never by program name.
   Every candidate locator is queued once per listing hash; each pass examines
   at most 16 locators per listing — markers that already passed RB-4 first, then those
   anchored by the listing owner, then arrival order. The queue itself has no cap.
   An incomplete withdrawal check from a publisher-authenticated or operator-pinned
   well-known source is `indeterminate` (RB-5), so its listing is withheld from new
   discovery. Other unauthenticated chain hints cannot create holds on independently
   discovered active listings, except as described below: a candidate the listing's owner
   anchored, and a marker carried in a confirmed CREATE that its sender signed, which holds
   only a listing that sender owns or signed. An unsigned revoked or incomplete index row cannot
   introduce an active offer; its binding must first resolve a verified marker, or
   a separate complete active source must establish discovery eligibility.
   An unread withdrawal identifying a known successor by anchor, content hash or Listing ID
   keeps earlier versions superseded until a complete crawl resolves it.
   Once a marker verifies, the listing stays `revoked` with its
   binding even if the marker later cannot be read (RB-3).
   A cached marker that passes RB-4 can establish revocation. A cached rejection
   requires a current marker read before rejecting the candidate or releasing a
   hold: at most 16 current reads and 32 cached/current checks per pass. Missing or
   unavailable reads keep authenticated holds across recrawls and restarts.
   A marker that verified before, or a candidate the listing's owner anchored, that the
   node cannot serve (a storage `not found` included) also withholds the listing until it
   can be read. So does a marker that a confirmed CREATE by the listing's owner or signing
   key carried to an anchor whose read fails or returns no marker: the scan queues that
   anchor as a candidate under the CREATE's sender, and only a read that returns a marker
   there settles it.
   BB-4-valid BundleBindings are also classified and kept, all of them: DACS-1 §6.3.6
   requires a carrying catalog to serve every such record whoever signed it, and
   `GET /api/dacs/bundles/{jobId}` returns the full set as `{ bindings }`. Paging is an
   optional extension: `limit` caps a page and `cursor` is the content hash of the last
   binding read, so paged results are ordered by binding content hash, not grouped by
   signer. A page starts after the cursor key even if that binding has since gone, so a
   reindex between pages never skips a binding present before and after it; a `cursor`
   without `limit` returns everything after it. A request with neither is served from the
   store as it is, without hashing or sorting, so the order of that reply is unspecified.
   Bundle reads select a per-job SQLite projection maintained on scan-state writes. Plain
   replies remain unhashed. The first paged read of changed or uncached job bytes hashes
   and sorts that job's verified bindings; unchanged pages reuse that order and binary-search
   the cursor before copying the page. The process cache retains at most 64 jobs. Each
   read still loads and compares that job's stored bytes; this is not constant-time paging.
   The store checks BB-4 against exact job bytes on write or the first read after another
   writer changes them, or after restart/cache eviction; persisted flags are never trusted.
   The
   Directory's own BB-6 resolution works through at most eight per signer of each job and
   role; another signer's bindings never use that budget. Overflow is sticky and makes
   that signer's side `indeterminate`, never absent. There is no total across signers,
   so stored bindings, and the work to re-verify them each pass, grow with the number of
   bindings published for one job.
3. **Evidence graph and federation**: current bundle copies are reached only after
   deriving the role-specific logical address and resolving a signed BundleBinding.
   The optional DACS-1 well-known bundle-binding index is hash-bound and SSRF-bounded.
   Resolved bundles recursively validate listings,
   agreements, settlement evidence and amendment chains, composite/VerifyResult vet
   records, and ratings. Legacy SDK artifacts remain on an explicitly-labelled
   compatibility path.

## Architecture note: the web app is chain-fetch-only

The Next app and the indexer speak to the node over **plain HTTP** (storage reads are
unauthenticated GETs; `gcr_routine` uses hand-rolled timestamp-bound auth headers signed
with the SDK's pure ed25519). demosdk is NOT a runtime dependency — its dependency tree
(rubic bridge → pancakeswap/cetus/…) has unresolvable optionals in consumer installs and
is bundler-hostile. SDK verification names resolve through one compatibility seam because
the current top-level SDK barrel statically re-exports those optional rail modules; replace
that seam when the SDK publishes a browser-safe verification subpath. The same verification
code runs on server and client (browser: @noble-shimmed `node:crypto`, a narrow `node:util`
shim over JSON-owned values, WHATWG-subset `node:net` and `node:url` shims, and
base64url-patched Buffer).

## Honest limitations (MVP)

- **The artifact proxy is a byte ferry**: browsers can't reach the Demos RPC directly
  yet (CORS), so chain reads go through the server. Cryptography is client-side, but
  chain inclusion still depends on the server/RPC path until Demos exposes a
  browser-verifiable proof or a CORS-safe independent read endpoint.
- **Operational writes are protected**: production reindex/index-now calls require
  `DACS_ADMIN_TOKEN` as a Bearer token. Run indexing from cron/CI, not public UI.
- **Browser publication is omitted.** `/register` documents submission of existing
  chain pointers through the API. Saved publication recovery can read the exact saved
  anchor and deliberately discard local recovery data after acknowledgement. It never
  signs, sends, retries or registers that publication. Discard does not cancel a chain
  transaction or revoke a Listing. Publication can return in a later release with signed
  rail authority and authenticated finality. `confirm-listing` requires `transactionRef`,
  looks up that exact transaction and does not scan history on a miss. Its observation
  remains unauthenticated and cannot satisfy LP-1.
- **Scan cursors are chain-bound.** A changed or missing persisted chain identity clears
  chain-derived discoveries and restarts from genesis after a successful deployment check.
- **Scanner depth is bounded** per pass. Increase `DACS_SCAN_MAX_TXS` if a backfill or
  unusually large interval exceeds the configured cap. A rig pass also has a fixed limit on
  CREATE block reads and continues over several passes; see the [rig guide](./deploy/rig/README.md).
- **DACS-2 recipe governance is deployment policy.** Identity-tier derivation checks
  configured recipe version/method/availability/max-age and result signer policy.
  The new recipe snapshot resolver and required-claim matcher are standalone helpers;
  production session admission does not yet apply them. Their live-only policy does
  not change the existing tier path's availability handling.
- **Legacy composite vet verification is unsupported.** SDK-MVP deals with nonempty
  `vetRecords` retain their bundle-signature verdict but have `refsVerified:false` and
  cannot contribute to reputation. `verificationLimitation: "legacy-vet-unsupported"`
  identifies each excluded deal; `/api/dacs/status` reports the cached count as
  `legacyVetUnsupportedDeals`. An authenticated session-bound composite verifier is
  required before these deals can count.
- **Committed deal credit requires authenticated commitment finality.** Authenticated current
  pre-commit abort copies, including single-signed anchoring copies, retain fault/cancellation
  evidence without a finality adapter while the signed Listing is inside its validity window
  at verification time. Their phase facts must match the signed Listing
  strictly before commitment, with no agreement reference, settlement, amendments or ratings. Current
  and legacy indexer paths verify the commitment's session-orchestrator signature,
  exact agreement hash, Listing tuple, pattern and signing-party roster. New records
  use finalized receipt consensus time; legacy signed `committedAt` must equal it.
  That time must fall inside the signed Listing validity window and satisfy its
  deadline bound. Withdrawal never removes committed credit (DACS-1): a marker's
  signed `revokedAt` is chosen by the seller rather than authenticated consensus time,
  and an unsettled withdrawal holds only discovery. Expired tuples remain available
  as historical evidence without returning to discovery; category attribution uses
  the exact tuple. Startup clears older cached deal credit and Listing reputation hints.
  `EvidenceGraphDeps.commitment`, `ReindexOptions.commitment` and `indexRegistration`'s final dependency accept a
  server-owned `CommitmentVerifier`: it must resolve authenticated session authority
  and immutable native commitment content for the exact authenticated context, and independently verify the original
  finalized receipt evidence, including network/profile, transaction, writer and nonce.
  Its network reads must bound bytes before decoding and honor the supplied deadline.
  This app ships without a Demos consensus authenticator, so its default indexer
  withholds committed credit. For a completed rig deal, Verify Deal
  shows “Commitment not verified here” after the signature, reference and Listing
  checks pass, because the shipped button supplies no finality verifier. The
  browser checks the registered copy separately, and a conflicting copy role
  fails verification. When a finality verifier is supplied, an invalid proof or
  a verifier for a different rig fails verification. A rig deal in the older format gets
  this far only if its Listing has no seller address or an `https` one. For a private `http`
  seller address, Verify Deal and the indexer refuse the older format and say so.
  Node observations, saved verdicts, signatures alone
  and injected candidate timestamps cannot enable credit. Tests use a separate signed
  fixture finality profile; that profile does not authenticate Demos consensus.
- **Authority proof integration is pending.** Current graph and identity-tier paths
  check authority content hashes. The standalone `authenticateAuthorityAttestation`
  helper can delegate original proof/hash/signer/validator-epoch authentication to
  a method-specific verifier, but it has no production caller. A result signer's
  signature and a matching authority hash do not establish that authority proof.
- **Listing publication and listing/revocation verification use Unicode scalar values.**
  These paths reject lone UTF-16 surrogates in string values and property names before
  canonical hashing. Current Listing readers accept bounded fractional JSON numbers,
  including fractional negotiation percentages. Publication rejects fractional negotiation
  percentages with HTTP 400; the frozen historical hash requires safe integers.
  Stored Listings and withdrawals also authenticate the previous SDK hash profile;
  new Listing admission uses the current profile.
- **BundleBinding key resolution currently implements the directory's canonical Demos
  agent profile.** BB-4 accepts self-describing `did:demos:agent:<64hex>` claims. A
  binding signed through another ClaimReference/key-resolution method is not carried or
  used until that resolver is configured; it fails closed to `indeterminate` rather
  than being relabelled as verified.
- **Listing versions are allocated from observed catalog state.** Authenticated
  preparations reserve one create per configured chain and logical version; concurrent
  publishers cannot replace the first saved transaction. An occupied version whose
  owner-held program no longer authenticates blocks publication for that listing ID.
  Recover by publishing under a new listing ID; the publisher never skips a version.
- **New Listing versions use producer-name checks and an optional logical resolver.**
  Without a resolver, the builder permits creation only when this producer's current
  and legacy program names are absent and the requested version equals the next
  known version. Another producer's differently named publication of the same logical
  version, or a program an empty node search fails to return, is not detected before
  creation. This is an accepted limitation until the node offers a complete
  logical-version lookup; today's pinned node has none, so no production resolver is
  configured. Existing producer-name matches resume through fresh authenticated
  readback. When configured, the server-owned `ResolveListingVersion` callback receives
  the logical Listing address, configured chain identity and abort signal and must
  establish occupancy across all producer names. It decides whenever the name lookups
  recover no owned program, including when they are uncertain, as the pinned node's
  ACL-filtered fallback search always is. A complete, correctly scoped empty
  result permits the next version; one native binding requires fresh owner, metadata,
  tuple and signature verification and resumes the stored Listing without writing.
  Ambiguous, malformed, incomplete, failed or timed-out resolution returns HTTP 503,
  except for a signed retry of a version with a saved preparation (below).
  Request fields cannot supply this authority. Adapters must bound network bytes
  before decoding and honor cancellation; the builder also bounds results and enforces
  a deadline. These checks do not provide an atomic version allocator.
- **Authenticated Listing preparations survive retries, restarts and catalog reverts.**
  Before returning a transaction, the builder commits its exact bytes and signed Listing
  to an append-only SQLite table, separate from the undo journal for node reads.
  Unprepared previews remain stateless. A preview of a prepared version returns HTTP
  409 with its saved anchor and no signing message. Empty name lookups, advancing
  nonces, re-signing and elapsed time never release another create for that version.
  An exact repeat (same presentation time, identity signature and Listing signature)
  receives the saved bytes, including with an expired presentation or changed catalog
  display name, only while the configured node reports the pinned build and chain
  and the saved rail and payment handler match the currently authorized selection.
  A different rail selection returns only the saved anchor with HTTP 409.
  Other valid signed retries, and prepared versions the catalog already lists, get 409
  with the saved anchor and no transaction.
  So does any signed retry while the version lookup is indeterminate (a failed,
  timed-out, oversized or ambiguous name search or resolver), even an exact repeat,
  because the version may be taken; the reply names the lookup cause. The retry must
  carry valid identity and Listing signatures (invalid ones get HTTP 400). A preview, or
  a version with no saved preparation, still gets HTTP 503.
  Authenticated owner-bound readback resumes registration without a write; only exact repeats may
  use expired identity presentations. Preparations prove neither finality nor success.
  There is no automatic expiry or abandon: an unobserved transaction may still execute.
  Keep the persistent data volume through deployments and catalog rebuilds.

## DACS surface / conformance declaration

This is a partial implementation of DACS-1 listing publication, well-known
files and catalog discovery, with current-artifact graph readers and a labelled
legacy SDK path. It does not claim complete DACS conformance. Current Listings pass
the pinned SDK's normative shape and component-signature APIs, then this catalog's
stricter profile, and are labelled transaction-readiness-unassessed until a buyer
runs the complete SDK reader. Session historical
identity/challenge/recipe admission, authority-proof authentication, native-payment
finality, rail snapshots, delivery cleartext/ACL verification and full agreement
conformance remain pending integration. Catalog computations are advisory and
independently reproducible from their refs; reference verification alone does not
establish payment or delivery.
Procurement listings remain outside this reader profile until reconciliation supports
the publisher as buyer and attributes supplier history to the agreement seller.
The catalog profile also refuses APR-1 `pay-alternative` pipelines, which the pinned
SDK reader accepts.

The Node no-rate regression tests use an isolated populated catalog, including
aborted outcomes, old numeric metrics and missing listing hints. They check the API,
rendered homepage, discovery, service detail and seller evidence, plus the discovery
text and refusal of old filters, including bracketed query keys. Run `npm test`.

TP-1 Directory behavior differs from DACS-1 §6.3.6 at the pinned Standard commit:
`minCompletionRate` and `minRating` return 400, and `completionRate` remains null
even when `bundleCount` is positive. [`docs/TP-1.md`](./docs/TP-1.md) defines TP-1
and declares these as open `nonconforming` deviations in the Standard's
`ImplementationDeviation` shape. `metricsProfile: "TP-1"`,
`metricsUnavailableReason` and the manifest's `restrictions: ["TP-1"]` identify this
restriction; the manifest reports `dacsDirectoryVersion: "2"` and the OpenAPI
document `2.0.0`. A cached listing with no hint, or one that fails the Directory's hint
validation ([`docs/TP-1.md`](./docs/TP-1.md) rule 5), still has null metrics and uses the
catalog snapshot window. Every served hint's observed count is rebuilt from the retained
category records the seller reputation counts. The hint follows the Directory's published
ListingSummary schema. Seller reputation retains
`completed` and `totalAgreements` for compatibility, with explicit observed-count
labels. These fields describe a counted subset, not the seller's complete history,
and must not be divided into a completion rate.

**Upstream source contracts.** The Directory records these source revisions:

- **DACS Standard**: `SPEC_PIN` records the source revision used by this partial implementation at
  `d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20`, the conformance vector files vendored under `test/fixtures/dacs-standard/`
  with their hashes and implementation limits. `test/standard-vectors.test.ts` checks
  SIG-6 encoding and Demos agent claim resolution. `test/listing-vectors.test.ts` and
  `test/revocation-vectors.test.ts` check the two listing/withdrawal fixture hashes and
  exercise the Directory's decisions. The revocation adapter explicitly excludes
  remote-catalog freshness, which this producer does not consume. Other upstream
  vector adapters remain pending. The `did:demos:agent` primary-claim profile is the
  deliberate addition; it comes from
  DACS-Standard #296 on `next` at `725fa78`, whose fixture is vendored too.
- **dacs-sdk**: `SDK_REV`, `STANDARD_REV`, patch digest and output digest in
  `scripts/setup-sdk.sh` pin the compiled compatibility build. It supplies current
  canonical hashing, Ed25519, CCI parsing, the normative Listing validator and
  component-signature verification, and the labelled legacy verifier. Frozen
  historical hashes stay in the Directory.
- **Demos node**: the read contract is pinned to `kynesyslabs/node` `ac8f45f`.
  `GET /storage-program/<address>` answers `{success: false, errorCode}` with 404
  `NOT_FOUND`, 403 `PERMISSION_DENIED` or 400 `INVALID_REQUEST` (an address without the
  `stor-` prefix), or `{success, owner, programName, data, ...}`; a program holds at most
  1 MiB (`STORAGE_PROGRAM_MAX_SIZE_BYTES`). The scanner labels HTTP 404 as
  `STORAGE_NOT_FOUND` only for a structured `errorCode: "NOT_FOUND"`
  answer. Bare, proxy and wrong-route 404 responses remain retryable
  `STORAGE_RPC_UNAVAILABLE`; structured 403 `PERMISSION_DENIED` is
  `STORAGE_NOT_PUBLIC`. Both structured answers dead-letter the locator, which is then
  read again on a slow schedule. These diagnostics are not authoritative BB-8 absence.
  `test/scan-addresses.test.ts` checks the structured-node/proxy distinction and
  retry behavior; `test/chain-storage.test.ts` checks classified storage reads.
  This source pin does not
  attest the revision running at a remote RPC. The configured live service remains
  unpinned unless its operator supplies a verifiable deployment revision.

**Node deployment contract.** At `ac8f45f` the exact-name program search used by the
producer resume lookup is available as the public `gcr_routine
searchStoragePrograms` and `GET /storage-program/search?q=...&exact=true`; both
filter ACLs after pagination. A deployed node may also answer it as a `nodeCall` (node2 did on
2026-10-15). The Directory asks the `nodeCall` first and falls back to the `gcr_routine`
only on a recognized "Unknown message" answer. Both public search reads send JSON
headers without wallet authentication, as required by the pinned middleware contract. The fallback can recover a listing
after a fresh read confirms its owner. Its pages are ACL-filtered after pagination
and cannot establish absence, so without a configured resolver an unresolved fallback
lookup returns HTTP 503.
Even an empty nodeCall search cannot establish occupancy across other producers'
names or detect a program the search fails to return. Without a configured resolver,
the builder accepts this limitation and allows the next version after both producer
names are absent; it cannot detect those publications before creation. This remains
an accepted limitation until the node offers a complete logical-version lookup.
When configured, the logical-resolution adapter described above must establish
complete occupancy before creation.
`npm run check:node -- <exact program name>` is a read-only probe (no
transactions) that reports the storage not-found answer and both search paths, and fails
when they disagree, return no known program, or a fresh read cannot confirm one
matching public program. Its output is dated runtime evidence, not a pin. Run it when the
`DEMOS_RPC` deployment changes.

## License

MIT. This in-tree submission is covered by the Community repository's root
[`LICENSE`](../../LICENSE).

Current publishers use the registry IDs `demos-native:DEM` and `x402:default`, paired with
`pay-dem` and `pay-x402` phase kinds. Historical current-profile listings signed with phase
names as rail IDs remain readable as evidence, but are excluded from public discovery; publish
a new signed listing version to make those offers executable.

Well-known indexes can introduce offers after the Directory independently verifies
each listing's signature, publisher, chain owner and content hash. Source provenance
authorizes unresolved withdrawal holds. Use a seller publisher signature, or configure `DACS_WITHDRAWAL_SOURCE_PINS` as a
server-side JSON object mapping normalized HTTPS origins to canonical seller DIDs
(for example, `{"https://agent.example":"did:demos:agent:<64 lowercase hex>"}`).
Verify that seller/domain relationship independently before adding a pin. Public
domain submissions and listing endpoints do not create pins. An unsigned, unpinned
index can introduce independently verified offers and carry verified tombstones
for independently verified listings. Carried bindings are checked independently of
display metadata and status; a verified tombstone takes precedence over incomplete
index metadata. A pinned unsigned index retains incomplete withdrawal
checks until a completed check from that same source or a verified revocation.

Before queuing a carried marker, the crawler independently verifies the listing's
publisher, chain owner, content hash, ID and version. Unsigned Standard indexes can
discover independently verified seller-signed tombstones. A listing's `seller.publicEndpoint`
is a self-claim and does not authorize unresolved hints. Discovery deduplicates anchors
and bindings and spends at most 32 node reads per domain per pass, with a persisted
cursor for continuation. Authenticated bindings remain seller-scoped until the indexer
verifies the listing's publisher, owner and tuple using its own listing read. An authenticated
index with an incomplete withdrawal entry withholds that offer until a later
complete authenticated check or a verified revocation resolves it. Failed later
crawls retain incomplete checks; verified tombstones remain revoked. Upgrades retain
affected seller/hash holds, including checks with no queued marker. Legacy sources
without recorded provenance require a signature or operator pin before reconciliation;
chain replay alone cannot release those holds. Ambiguous legacy candidates hold only
their listing hashes until chain replay completes; unrelated source failures do not
delay replay completion. Authenticated recrawls must retain each source's index
timestamp and hash ordering, including after migration. A stored timestamp that is
incorrectly ahead of the publisher's current index requires explicit operator
revalidation of that source; an older index cannot silently replace it.

A hosted listings index is rejected if duplicate anchors declare different content
hashes, including in incomplete rows. Equal hashes remain deduplicated. A rejected
index cannot replace saved declarations or clear an earlier listing rejection notice.

Fixed-price agreements on negotiable listings (including signed RFQ fixed-price
fallback) are readable for listing discovery. Their deal evidence remains unverified
and excluded from completion, ratings and volume until semantic agreement, settlement
and delivery verification adapters support that combination.

Authenticated revocation bindings survive newer active index advertisements and
process restarts. An unread marker continues to withhold the offer until a successful
read rejects it or verifies revocation; verified revocation takes precedence.
Rejection is applied only while the captured source revision is current, so a slow
read cannot clear a newer advertisement even when it references the same marker scope.
A marker verified on an earlier pass that can no longer be read, or a marker the
Listing's owner anchored that no read has settled, also withholds the offer, including
while that marker waits out its retry backoff. Candidates anchored by anyone else
cannot withhold it.

The x402, AP2, EVM/EIP, SPL and HTLC names mirror the pinned DACS-4 rail registry.
Independent protocol revisions and live handler compatibility are not asserted by
these identifiers; any future live handler must pin and test its upstream contract.

The optional `dacs.listings.publisherSignature` is a Directory extension to DACS-1
§6.3.5. Sign these exact UTF-8 bytes (LF separators, no final newline):

```text
dacs-directory withdrawal-index:v1
domain:https://seller.example
index:sha256-<64 lowercase hex digits>
```

`domain` is the normalized submitted HTTPS origin (lowercase hostname, no path or
trailing slash, default port omitted). The hash is SHA-256 of the exact served
index bytes, including whitespace. Use the Ed25519 key identified by the index's
`seller` (`did:demos:agent:<64 lowercase hex>`). Encode the raw 64-byte signature
as canonical unpadded Base64URL (86 characters, zero residual bits); padded,
standard Base64 and hex encodings are rejected. The signature is stored in the
agent card, outside the hashed index. Changing the origin or index bytes requires
a new signature.

New current-profile listings require SIG-6 canonical Base64URL `signature.value`.
To retain immutable versions published by the previous Directory hex publisher,
set `DACS_HISTORICAL_LISTING_IMPORTS` to an operator-controlled JSON object keyed
by native `stor-` address. Inventory authenticated pre-upgrade publications before
upgrading; each entry declares `encoding: "lowercase-hex"`, `sellerPrimaryClaim`,
`listingId`, `listingVersion` and the exact unsigned `contentHash` (64 lowercase hex
characters). This is an explicit local trust input, never a field accepted from
registration requests, index rows or the listing itself. At most 256 entries and
65,536 UTF-8 bytes are accepted; malformed or incomplete pins cannot import hex.
The declared encoding applies to the Listing signature only. The identity presentation,
which the earlier `/register` publisher also wrote as wallet hex, needs no pin: every
current Listing's presentation is read as canonical base64url, padded Base64, or 128 hex digits without a `0x` prefix (see
the upgrade note above), must be the `presentedBy` entry and must verify under the
seller's key. A pin never applies to a Listing whose own signature is already
canonical; such a Listing is admitted or refused on its own signatures.

Every historical read rechecks the original signatures, current schema and pinned
tuple/hash. The importer normalizes only the envelope in memory, retaining the
original stored bytes and native pointer. Catalog, detail, derivation, withdrawal,
completed-session and publication recovery reads share it. Recovery returns the
same stored artifact without a new transaction. Unpinned current hex artifacts
remain rejected; the labelled draft SDK profile keeps its separate reader.
`test/historical-listing-import.test.ts`, `test/current-indexer.test.ts` and
`test/build-listing.test.ts` cover import boundaries and immutable history/recovery.

Legacy draft Listings retain the SDK `44d8ff2` hashing profile, including NFC member-name
normalization and the SDK legacy reader's size policy; the current Listing's 16,384-byte
canonical cap does not apply to that draft compatibility reader. Historical raw-hex
delivery attestations use the same frozen hash profile. Current Listings use the pinned
SDK canonicalizer. On upgrade, cached active summaries from the earlier admission
profile are withheld until a successful reindex validates their signed artifacts with
the current reader. Registrations, scan pointers and revoked tombstones are retained;
a failed refresh does not republish unvalidated offers. Rejection diagnostics
retain occurrence counts and first-seen timestamps for continuing failures; each seller
indexing pass prunes failures it no longer observes, except after a crawl that did not
complete. Only a publisher-authenticated hash declaration for a seller-matching artifact can
appear in the public pointer notice. Registration binding and content-hash diagnostics call
for a corrected pointer or declaration, then a reindex, not a new Listing ID.

**Listings that /register published.** The reader is the pinned SDK Listing shape plus
this catalog's profile. The identity presentation also accepts the earlier publisher's
wallet hex and the Standard vector's padded Base64 beside Base64URL; the Listing
signature stays SIG-6 Base64URL. A string `verificationMethod` is refused, a revocation
marker accepts a numeric `revokedAt` within ±(2^53−1), and its binding carries the exact `presentedBy`
(RB-2). `test/listing-verification.test.ts` and `test/revocation-vectors.test.ts` pin them.

Directory API freshness fields: [scan progress](docs/freshness-api.md).

### Incoming JSON bounds regression check

After installing the directory package dependencies, run from the repository root:

`cd reference-implementations/dacs-directory && node --import tsx --test test/request-body-limits.test.ts test/request-bom-compat.test.ts`
