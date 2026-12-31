import { directoryRig } from "./rig.js";
import { publicDemosRpcUrl } from "./substrateDiscovery.js";
import { LISTING_QUERY_PARAMETERS } from "./testnetMetricPolicy.js";
import { LISTING_REJECTION_CODES } from "./listingAdmission.js";
import { MAX_CLAIM_QUERY_BYTES } from "./discovery.js";

const claimBoundDescription = (purpose: string): string =>
  `${purpose}. At most ${MAX_CLAIM_QUERY_BYTES} UTF-8 bytes as sent, before any trimming; a longer value gets 400.`;

export const artifactProfiles = ["dacs-v0.1", "legacy-sdk-v0.1", "fixture-listing"] as const;

/** Every state the public list can be in; an answer names exactly one of them. */
export const LIST_STATES = ["in-sync", "behind", "tip-unknown", "update-failed", "out-of-date",
  "network-reset", "other-network", "not-indexed"] as const;
const listStateProperties = {
  listState: { enum: LIST_STATES, description: "The state of the public list. Other answers also report network-reset, other-network and not-indexed during the first full read after an admission upgrade. update-failed: the last run failed or the node's newest transaction is below the saved position. out-of-date: the last complete run is older than 30 minutes. network-reset: the list is hidden until a complete run on the reset network. other-network: the node serves another network than the configured one, so nothing in the list can be checked now." },
  listMessage: { type: "string", description: "The message shown with the state; empty before the first index." },
} as const;
const OTHER_NETWORK_REFUSAL = "The node serves another network than the configured one; the body carries listState and listMessage.";

export const scanProgressSchema = {
  type: "object", additionalProperties: false,
  required: ["cursor", "tip", "lag", "cursorAdvancedAt", "lastSuccessfulFullScanAt", "fromTx"],
  properties: Object.fromEntries(["cursor", "tip", "lag", "cursorAdvancedAt", "lastSuccessfulFullScanAt", "fromTx"]
    .map((key) => [key, { type: ["integer", "null"], minimum: 0 }])),
} as const;
// Local Directory constraint: non-negative safe integer counts and Unix milliseconds.
const safeUint = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;

// ECMAScript `\s` outside the control range, spelled out so that validators
// whose `\s` differs (Python's omits U+FEFF) read the pattern the same way.
const PATTERN_SPACE = "\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";
const CANONICAL_STRING_PATTERN =
  `^[^${PATTERN_SPACE}\\u0000-\\u001f\\u007f](?:[^\\u0000-\\u001f\\u007f]*[^${PATTERN_SPACE}\\u0000-\\u001f\\u007f])?$`;

/**
 * The no-rate testnet restriction this Directory applies. TP-1 is a Directory-local
 * profile: completion cannot be verified on testnet, so rates and rating values are
 * null and the advisory DACS-1 §6.3.6 `minCompletionRate` and `minRating` filters
 * are refused. The manifest, OpenAPI document and listing schema describe it.
 */
export const TESTNET_RESTRICTIONS = ["TP-1"] as const;

export const listingSummarySchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "/schemas/listing-summary.v2.schema.json",
  title: "DACS Directory ListingSummary",
  description: "Discovery projection with unassessed transaction readiness. Pay-bearing Listings use concrete pay phases; pay-alternative and procurement Listings are outside this Directory profile.",
  type: "object",
  required: ["listingId", "version", "contentHash", "anchor", "seller", "offering", "pricing", "catalogObservedAt", "transactionReadiness"],
  properties: {
    listingId: { type: "string", minLength: 1 },
    version: { type: "integer", minimum: 1 },
    contentHash: { type: "string", minLength: 1 },
    anchor: {
      type: "object", required: ["kind", "locator"], additionalProperties: false,
      properties: { kind: { type: "string" }, locator: { type: "string" } },
    },
    seller: {
      type: "object", required: ["primaryClaim", "displayName"], additionalProperties: false,
      properties: { primaryClaim: { type: "string" }, displayName: { type: "string" } },
    },
    artifactProfile: { enum: artifactProfiles },
    publicEndpoint: { type: "string", format: "uri" },
    reachabilityHint: {
      type: "object",
      required: ["status", "checkedAt"],
      additionalProperties: false,
      properties: {
        status: { enum: ["reachable", "unreachable", "unknown"] },
        checkedAt: { type: "integer", minimum: 0 },
        surface: { type: "string", format: "uri" },
      },
    },
    offering: {
      type: "object", required: ["title", "category", "tags"],
      properties: {
        title: { type: "string" }, description: { type: "string" }, category: { type: "string" },
        tags: { type: "array", items: { type: "string" } }, rails: { type: "array", items: { type: "string" } },
        paymentPhases: {
          type: "array",
          items: { type: "object", required: ["kind", "rail"], properties: { kind: { type: "string" }, rail: { type: "string" } } },
        },
        flowPhases: { type: "array", items: { type: "string" } },
        delivery: { type: "array", items: { type: "string" } }, negotiation: { type: "array", items: { type: "string" } },
        deliverable: { type: "object" },
      },
    },
    pricing: {
      type: "object", properties: {
        kind: { enum: ["fixed", "negotiable", "auction", "metered"] }, priceHint: { type: "string" },
        currency: { type: "string" }, unit: { type: "string" }, minPct: { type: "number" },
        maxPct: { type: "number" }, selectionRule: { type: "string" }, minTotalHint: { type: "string" },
      },
    },
    status: { enum: ["active", "revoked"], description: "Left out while listState is other-network, when the Directory cannot tell whether the Listing is still active." },
    revocation: {
      type: "object",
      required: [
        "sellerPrimaryClaim", "listingId", "listingVersion", "listingContentHash",
        "logicalAddress", "markerAnchor", "markerContentHash",
      ],
      additionalProperties: false,
      properties: {
        sellerPrimaryClaim: { type: "string", minLength: 1 },
        listingId: { type: "string", minLength: 1 },
        listingVersion: { type: "integer", minimum: 1 },
        listingContentHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
        logicalAddress: { type: "string", pattern: "^dacs1-revoked:" },
        markerAnchor: {
          type: "object", required: ["kind", "locator"], additionalProperties: false,
          properties: { kind: { type: "string" }, locator: { type: "string" } },
        },
        markerContentHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
    catalogObservedAt: { type: "integer" },
    transactionReadiness: {
      type: "object",
      required: ["disposition", "reason"],
      additionalProperties: false,
      properties: {
        disposition: { const: "unassessed" },
        reason: { type: "string", minLength: 1 },
      },
      description: "Catalog admission is not buyer/session admission. Run the current SDK Listing reader with buyer-local dependencies before transacting.",
    },
    reputationHint: {
      type: "object",
      description: "TP-1 observed history; completion and fault rates and numeric reputation scores are unavailable. bundleCount is recomputed on read from the retained records the seller reputation counts; a missing or malformed cached hint uses the listing category and the catalog snapshot window. categoryScope equals offering.category or is a dot-separated prefix of it, and windowStart <= windowEnd (Unix milliseconds).",
      additionalProperties: false,
      required: [
        "categoryScope", "completionRate", "counterpartyAdjustedCompletionRate", "counterpartyFaultRate",
        "averageBuyerRating", "averageSellerRating", "bundleCount", "windowStart", "windowEnd",
        "computedAt", "metricsUnavailableReason", "metricsProfile", "observedOutcomesLabel",
      ],
      properties: {
        categoryScope: {
          type: "string",
          minLength: 1,
          // No leading or trailing white space, C0 control or DEL; NFC cannot be expressed here.
          pattern: CANONICAL_STRING_PATTERN,
          description: "A canonical string: equal to its trim(), NFC-normalized, and free of C0 control characters and DEL.",
        },
        completionRate: { type: "null" },
        counterpartyAdjustedCompletionRate: { type: "null" },
        counterpartyFaultRate: { type: "null" },
        averageBuyerRating: { type: "null" },
        averageSellerRating: { type: "null" },
        metricsUnavailableReason: { const: "Completion verification unavailable" },
        metricsProfile: { const: "TP-1" },
        observedOutcomesLabel: { type: "string" },
        bundleCount: safeUint,
        windowStart: safeUint,
        windowEnd: safeUint,
        computedAt: safeUint,
      },
    },
    inspection: {
      type: "object",
      required: ["artifactType", "maturity", "href"],
      additionalProperties: false,
      properties: {
        artifactType: { const: "directory-service-profile" },
        maturity: { enum: ["listed", "sample-backed", "callable", "strict-bundle-history", "live-paid"] },
        href: { type: "string", format: "uri-reference" },
      },
    },
  },
  allOf: [{
    if: { properties: { status: { const: "revoked" } }, required: ["status"] },
    then: { required: ["revocation"] },
    else: { not: { required: ["revocation"] } },
  }],
} as const;

export const deadLetterDiagnosticSchema = {
  type: "object",
  additionalProperties: false,
  required: ["locator", "kind", "classification", "code", "message", "attempts", "firstSeenAt", "lastSeenAt", "retryState"],
  properties: {
    locator: { type: "string", pattern: "^stor-[0-9a-f]{40}$" },
    kind: { type: "string" },
    classification: { enum: ["dacs-artifact", "unclassified-storage"] },
    code: { type: "string", description: "Stable public-safe failure code; internal errors are not exposed." },
    message: { type: "string", description: "Public-safe remediation guidance, never a raw exception or payload." },
    attempts: { type: "integer", minimum: 1 },
    firstSeenAt: { type: "integer" },
    lastSeenAt: { type: "integer" },
    retryState: {
      enum: ["exhausted", "periodic"],
      description: "periodic: the locator is still read again on a slow schedule. exhausted: no further read is scheduled; a new transaction that names it still causes one.",
    },
  },
} as const;

export const listingRejectionDiagnosticSchema = {
  type: "object",
  additionalProperties: false,
  required: ["locator", "code", "message", "publicNotice", "guidance", "occurrences", "firstSeenAt", "lastSeenAt"],
  properties: {
    locator: { type: "string", pattern: "^stor-[0-9a-f]{40}$" },
    listingId: { type: "string", pattern: "^[A-Za-z0-9._~-]{1,128}$" },
    listingVersion: { type: "integer", minimum: 1 },
    code: { enum: LISTING_REJECTION_CODES },
    message: { type: "string", description: "Public-safe explanation of the failed listing admission." },
    publicNotice: { type: "boolean" },
    guidance: { type: "string", description: "Public-safe recovery guidance for the failed admission." },
    occurrences: { type: "integer", minimum: 1 },
    firstSeenAt: { type: "integer", minimum: 0 },
    lastSeenAt: { type: "integer", minimum: 0 },
  },
} as const;

export const indexerScanRunSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "started_at", "finished_at", "from_tx", "to_tx", "chain_tip", "txs_scanned", "artifacts_observed", "rejected", "status"],
  properties: {
    id: { type: "integer", minimum: 1 },
    started_at: { type: "integer", minimum: 0 },
    finished_at: { type: ["integer", "null"], minimum: 0 },
    from_tx: { type: "integer", minimum: 0 },
    to_tx: { type: ["integer", "null"], minimum: 0 },
    chain_tip: { type: ["integer", "null"], minimum: 0,
      description: "Tip observed during this run's scan, including a partial scan; null when none was observed. Never the scan cursor or a previous run's tip." },
    txs_scanned: { type: "integer", minimum: 0 },
    artifacts_observed: { type: "integer", minimum: 0 },
    rejected: { type: "integer", minimum: 0 },
    status: { enum: ["running", "complete", "failed"] },
  },
} as const;

export const catalogStatusSchema = {
  type: "object",
  required: [
    "generatedAt", "legacyVetUnsupportedDeals", "syncedToTx", "chainLatestTx", "settledTip", "txsBehind", "cursorAheadBy",
    "chainResetSuspected", "cursorAdvancedAt", "secondsSinceCursorAdvanced",
    "cursorStallThresholdSeconds", "cursorStalled", "indexer", "scanProgress", "listState", "listMessage",
  ],
  properties: {
    ...listStateProperties,
    lastRunReason: { type: "string", description: "Present only when the last run failed at the scan limit: names the setting DACS_SCAN_MAX_TXS and its value." },
    scanProgress: scanProgressSchema,
    generatedAt: { type: "integer" },
    legacyVetUnsupportedDeals: { type: "integer", minimum: 0 },
    syncedToTx: { type: "integer" },
    chainLatestTx: { type: ["integer", "null"] },
    settledTip: { type: ["integer", "null"], minimum: 0 },
    txsBehind: { type: ["integer", "null"] },
    cursorAheadBy: { type: ["integer", "null"], minimum: 0 },
    chainResetSuspected: { type: ["boolean", "null"] },
    cursorAdvancedAt: { type: ["integer", "null"], minimum: 0 },
    secondsSinceCursorAdvanced: { type: ["integer", "null"], minimum: 0 },
    cursorStallThresholdSeconds: { type: "integer", minimum: 1, maximum: 86400 },
    cursorStalled: { type: ["boolean", "null"] },
    indexer: {
      type: "object",
      required: [
        "storage", "artifacts", "deadLetters", "deadLetterDiagnostics",
        "listingRejectionDiagnostics", "lastRun",
      ],
      properties: {
        storage: { const: "sqlite-wal" },
        artifacts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        deadLetters: { type: "integer", minimum: 0 },
        deadLetterDiagnostics: {
          type: "object",
          required: ["scope", "total", "byCode", "byKind", "query", "returned", "hasMore", "items"],
          properties: {
            scope: { const: "storage-read" },
            total: { type: "integer", minimum: 0 },
            byCode: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
            byKind: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
            query: {
              type: "object", required: ["locator", "limit"], additionalProperties: false,
              properties: {
                locator: { type: ["string", "null"], pattern: "^stor-[0-9a-f]{40}$" },
                limit: { type: "integer", minimum: 1, maximum: 100 },
              },
            },
            returned: { type: "integer", minimum: 0, maximum: 100 },
            hasMore: { type: "boolean" },
            items: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/DeadLetterDiagnostic" } },
          },
        },
        listingRejectionDiagnostics: {
          type: "object",
          required: ["scope", "total", "publicTotal", "byCode", "query", "returned", "hasMore", "items"],
          properties: {
            scope: { const: "listing-admission" },
            publicTotal: { type: "integer", minimum: 0 },
            total: { type: "integer", minimum: 0 },
            byCode: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
            query: {
              type: "object", required: ["locator", "limit"], additionalProperties: false,
              properties: {
                locator: { type: ["string", "null"], pattern: "^stor-[0-9a-f]{40}$" },
                limit: { type: "integer", minimum: 1, maximum: 100 },
              },
            },
            returned: { type: "integer", minimum: 0, maximum: 100 },
            hasMore: { type: "boolean" },
            items: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ListingRejectionDiagnostic" } },
          },
        },
        lastRun: { anyOf: [{ $ref: "#/components/schemas/IndexerScanRun" }, { type: "null" }] },
      },
    },
  },
} as const;

/** 2: TP-1 refuses the DACS-1 §6.3.6 rate filters and publishes null rates. */
export const DACS_DIRECTORY_VERSION = "2";

export const directoryManifest = (origin: string, demosRpc = publicDemosRpcUrl()) => ({
  name: "DACS Directory",
  description: "A discovery catalog for signed, chain-anchored DACS agent services.",
  dacsDirectoryVersion: DACS_DIRECTORY_VERSION,
  restrictions: TESTNET_RESTRICTIONS,
  humanUrl: origin,
  agentCard: `${origin}/.well-known/agent.json`,
  api: `${origin}/api/dacs`,
  catalog: `${origin}/api/dacs/listings`,
  bundleBindings: `${origin}/api/dacs/bundles/{jobId}`,
  openapi: `${origin}/openapi.json`,
  schemas: { listingSummary: `${origin}/schemas/listing-summary.v2.schema.json` },
  substrates: {
    demos: {
      network: directoryRig() ? "rig" : "testnet",
      ...(directoryRig()?.stamp),
      rpcUrl: demosRpc,
      anchors: {
        "storage-program": {
          locatorPattern: "^stor-[0-9a-f]{40}$",
          read: {
            method: "GET",
            urlTemplate: `${demosRpc}/storage-program/{locator}`,
            authentication: "none",
            responseSuccessPointer: "/success",
            responseDataPointer: "/data",
            responseOwnerPointer: "/owner",
            responseProgramNamePointer: "/programName",
          },
        },
      },
    },
  },
  status: `${origin}/api/dacs/status`,
  inspectService: `${origin}/api/dacs/inspect-service/{listingId}/{version}?seller={primaryClaim}`,
  artifactProfiles: {
    current: "dacs-v0.1",
    compatibility: "legacy-sdk-v0.1",
    fixture: "fixture-listing",
    missingProfileMeans: "legacy-sdk-v0.1",
  },
  maturity: {
    listings: "dual-profile discovery reader; browser publication omitted; pay-bearing preparation requires verified rail authority",
    identityTier: "self-declared unless a fresh DACS-2 verifiedBy result is resolved",
    reputation: "Completion verification unavailable. Testnet publishes observed counts and individual evidence; completion and fault rates and numeric reputation scores are null.",
  },
  verification: {
    policy: "strict party signatures plus referenced-artifact signature/hash checks",
    limitation: "RPC bytes pass through the directory server; client verification proves internal consistency, not independent chain inclusion.",
  },
  filters: LISTING_QUERY_PARAMETERS,
});

export const openApiDocument = (origin: string) => ({
  openapi: "3.1.0",
  info: {
    title: "DACS Directory API",
    // 2.0.0: minCompletionRate and minRating were removed (now refused with 400 under TP-1).
    version: "2.0.0",
    description: "Discover DACS services and retrieve signed chain artifacts. Pay-bearing Listings use concrete pay phases; pay-alternative and procurement Listings are outside this Directory profile. Catalog admission does not establish transaction readiness.",
  },
  servers: [{ url: origin }],
  paths: {
    "/api/dacs": { get: { summary: "API index", responses: { "200": { description: "Linked API capabilities" } } } },
    "/api/dacs/listings": {
      get: {
        summary: "Search active services and verified withdrawal records",
        description: "Completion verification unavailable. Rate and score filters (including minCompletionRate and minRating), sorting and ranking parameters, and every query name not listed here are refused with 400 on testnet.",
        parameters: [
          { name: "category", in: "query", schema: { type: "string" } },
          { name: "tag", in: "query", schema: { type: "array", items: { type: "string" } }, style: "form", explode: true },
          { name: "rail", in: "query", schema: { type: "string" } },
          { name: "credential", in: "query", schema: { type: "string" } },
          { name: "primaryClaim", in: "query", description: claimBoundDescription("Seller claim or claim-scheme prefix"), schema: { type: "string" } },
          { name: "identityTier", in: "query", schema: { enum: ["institutional", "verified", "self-declared"] } },
          { name: "priceMax", in: "query", schema: { type: "string", pattern: "^(?=.*[0-9])[0-9]*\\.?[0-9]*$" } },
          { name: "q", in: "query", description: "Directory full-text search extension", schema: { type: "string" } },
          { name: "profile", in: "query", description: "Artifact compatibility profile", schema: { enum: artifactProfiles } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } },
          { name: "cursor", in: "query", schema: { type: "string" } },
        ],
        responses: { "200": { description: "A cursor-paginated listing page with persisted scan progress", content: { "application/json": { schema: { type: "object", required: ["listings", "total", "scanProgress"], properties: { ...listStateProperties, listings: { type: "array", items: { $ref: "#/components/schemas/ListingSummary" } }, total: { type: "integer" }, cursor: { type: "string" }, scanProgress: scanProgressSchema } } } } }, "400": { description: `Invalid query, an unlisted query name, unavailable rate/score filtering or ranking, or primaryClaim over ${MAX_CLAIM_QUERY_BYTES} bytes` } },
      },
    },
    "/api/dacs/listings/{listingId}/{version}": {
      get: {
        summary: "Retrieve and re-verify a listing artifact",
        parameters: [
          { name: "listingId", in: "path", required: true, schema: { type: "string" } },
          { name: "version", in: "path", required: true, schema: { type: "integer" } },
          { name: "seller", in: "query", description: claimBoundDescription("Disambiguates seller-scoped listing IDs"), schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "Signed listing artifact" },
          "400": { description: `seller over ${MAX_CLAIM_QUERY_BYTES} bytes` },
          "404": { description: "Listing not found" },
          "409": { description: "Ambiguous archived listing version: more than one distinct signed Listing matches the requested id and version. Pass seller to disambiguate seller-scoped IDs; ambiguity within one seller still returns 409. " + OTHER_NETWORK_REFUSAL },
          "502": { description: "Anchor verification failed" },
          "503": { description: "The listing anchor is unavailable or the node reports no storage program at the anchor; no cached copy is served" },
        },
      },
    },
    "/api/dacs/bundles/{jobId}": {
      get: {
        summary: "Retrieve every BB-4-verified DACS-5 BundleBinding this catalog holds for the job, whoever signed it",
        parameters: [
          { name: "jobId", in: "path", required: true, schema: { type: "string", minLength: 1, maxLength: 160 } },
          { name: "limit", in: "query", required: false, description: "Optional paging extension: the most bindings in a reply. Without it the reply carries every binding after `cursor` (all of them when there is no cursor). The binding read loads only this job's projected bytes. The first paged read of changed or uncached bytes hashes and sorts the verified set; unchanged pages reuse that order. Each read still loads and compares the job bytes; the process cache retains at most 64 jobs", schema: { type: "integer", minimum: 1, maximum: 200 } },
          { name: "cursor", in: "query", required: false, description: "Optional paging extension: the content hash of the last binding already read. Paged bindings are ordered by content hash, not by signer, and the reply starts after the cursor even if that binding is gone. The binding read loads only this job's projected bytes. The first paged read of changed or uncached bytes hashes and sorts the verified set; unchanged pages reuse that order. Each read still loads and compares the job bytes; the process cache retains at most 64 jobs", schema: { type: "string", pattern: "^[0-9a-f]{64}$" } },
        ],
        responses: {
          "200": { description: "`{ bindings }` with every BundleBinding, in unspecified order. A paged reply (with `limit` or `cursor`) is ordered by content hash, and with `limit` also carries `total` and, when more remain, the next `cursor`. It adds `listState` and `listMessage` for network-reset and other-network" },
          "400": { description: "Invalid jobId or pagination" },
        },
      },
    },
    "/api/dacs/inspect-service/{listingId}/{version}": {
      get: {
        summary: "Retrieve a verifier-ready Directory service profile envelope",
        parameters: [
          { name: "listingId", in: "path", required: true, schema: { type: "string" } },
          { name: "version", in: "path", required: true, schema: { type: "integer" } },
          { name: "seller", in: "query", required: true, description: claimBoundDescription("Identifies the seller-scoped listing ID"), schema: { type: "string", minLength: 1, pattern: "\\S" } },
        ],
        responses: {
          "200": { description: "Directory service profile inspection envelope" },
          "400": { description: `Seller is required, or over ${MAX_CLAIM_QUERY_BYTES} bytes` },
          "404": { description: "Listing not found" },
          "409": { description: OTHER_NETWORK_REFUSAL },
        },
      },
    },
    "/api/dacs/sellers/{primaryClaimRef}": {
      get: {
        summary: "Retrieve seller identity, services, reputation hints, and deals",
        parameters: [{ name: "primaryClaimRef", in: "path", required: true, description: claimBoundDescription("Seller claim, percent-encoded once"), schema: { type: "string" } }],
        responses: {
          "200": { description: "Seller view. For other-network it carries listState and listMessage and marks no deal as checked" },
          "400": { description: `primaryClaimRef over ${MAX_CLAIM_QUERY_BYTES} bytes` },
          "404": { description: "Seller not found" },
        },
      },
    },
    "/api/dacs/status": {
      get: {
        summary: "Catalog freshness and bounded indexer diagnostics",
        parameters: [
          { name: "deadLetterLimit", in: "query", description: "Maximum recent active dead-letter diagnostics to return.", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
          { name: "locator", in: "query", description: "Return diagnostics for one exact lowercase storage locator.", schema: { type: "string", pattern: "^stor-[0-9a-f]{40}$" } },
        ],
        responses: {
          "200": { description: "Indexer freshness, cursor-stall, and public-safe rejection state", content: { "application/json": { schema: { $ref: "#/components/schemas/CatalogStatus" } } } },
          "400": { description: "Invalid diagnostics query" },
        },
      },
    },
  },
  components: { schemas: {
    ListingSummary: listingSummarySchema,
    DeadLetterDiagnostic: deadLetterDiagnosticSchema,
    ListingRejectionDiagnostic: listingRejectionDiagnosticSchema,
    IndexerScanRun: indexerScanRunSchema,
    CatalogStatus: catalogStatusSchema,
  } },
});
