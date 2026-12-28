/**
 * Full reindex, callable: incremental chain scan to the tip, §6.3.5 domain
 * crawl, then re-verify every registration (submitted + discovered) against
 * chain state and rewrite the catalog cache. Used by the CLI (npm run index)
 * and by POST /api/dacs/reindex (the UI's refresh button).
 */
import { directoryRig } from "./rig.js";
import { discoveredDealKey, normalizeScanState, ownArray, SCAN_STATE_SCHEMA_VERSION } from "./scanState.js";
import { MAX_REGISTRATION_BUNDLE_BINDINGS, parseRegistration } from "./registration.js";
import { ownerSignedRegistration } from "./registrationSig.js";
import { collectUnresolvedWithdrawals, mergeScannedListingAnchors, mergeUnresolvedWithdrawals } from "./listingVersions.js";
import { boundedJson } from "./artifactLimits.js";
import { canonicalDemosAgentClaim } from "./claimRef.js";
import { createHash } from "node:crypto";
import { indexRegistration, listingBindingRejection, type ResolveIdentities } from "./indexer";
import { readAnchorResult, type AnchorRead } from "./chain";
import { findValidListingRevocation, revocationSellerClaim, selfSignedListingRevocation, verifyAnchoredListingResult, type VerifiedListing } from "./listingVerification";
import { catalogBundleBindings, verifyBundleBinding } from "./bundleBinding";
import {
  readChainTip,
  scanChain,
  scanConsensusAnchorBackfill,
  type ChainTip,
} from "./scan";
import { blockToSave, checkSavedBlock } from "./savedBlock";
import { chainResetRequired, chainResetThreshold } from "./chainContinuity";
import { scanStateCurrent, servedCatalogChain, servedChainUnchanged, type ServedCatalogChain } from "./chainGate";
import type { catalogNodeDeployment } from "./listingFinality";
import { crawlDomains, normalizeSubmittedDomain, revocationBindingKey, wellKnownWithdrawalProvenance, type WellKnownAgent } from "./wellknown";
import { upsertCounterpartyEvidenceSeller } from "./counterpartyEvidence";
import { refreshReachabilityHints } from "./reachability";
import {
  openChainReadWindow,
  commitChainReadWindow,
  revertChainReadWindow,
  loadStoredCatalog,
  storedListChain,
  loadDomains,
  loadFixtureSeeds,
  loadRegistrations,
  loadScanState,
  admitRevocationCandidates,
  retainListingRevocation,
  retainedListingRevocation,
  recordWellKnownWithdrawalCheck,
  loadWithdrawalCursor,
  saveWithdrawalCursor,
  finishWithdrawalCarriageReplay,
  loadCatalogChain,
  invalidateCatalogChain,
  resetCatalogChain,
  publishCatalogChain,
  saveScanState,
  beginScanRun,
  finishScanRun,
  loadRetryableArtifacts,
  recordArtifact,
  pruneFailureHistory,
  pruneListingRejections,
  recordArtifactFailure,
  loadUnanchoredBundleTargets,
  recordConsensusAnchors,
  throwIfInfrastructureError,
  type ServedNetwork,
} from "./store";
import type { BundleBinding, Registration } from "./types";
import type { ResolveRecipe } from "./identityVerification";
import type { CommitmentVerifier } from "./commitmentFinality";
import type { TestnetStartupCheck } from "./testnetDeployment.js";

export interface ReindexSummary {
  sellers: number;
  newTxs: number;
  cursor: number;
}

export interface ReindexOptions {
  log?: (line: string) => void;
  /**
   * Deployment startup gate, run after interrupted-pass rollback and before any scan work.
   * The testnet index CLI supplies its profile and compiled-RPC check; a refusal is recorded.
   */
  startupCheck?: () => Promise<TestnetStartupCheck>;
  /**
   * Identity resolver injected by tests or alternate deployments. Production
   * CLI/routes use the narrow authenticated fetch implementation in gcr.ts.
   */
  resolveIdentities?: ResolveIdentities;
  resolveRecipe?: ResolveRecipe;
  /** Server-owned consensus authenticator; omitted deployments withhold committed credit. */
  commitment?: CommitmentVerifier;
  /** Node deployment read injected by tests; production reads the configured node. */
  nodeDeployment?: typeof catalogNodeDeployment;
  /** Alternate discovery transport for deterministic/offline deployments. */
  crawlWellKnown?: typeof crawlDomains;
}

export async function reindexAll(opts: ReindexOptions = {}): Promise<ReindexSummary> {
  revertChainReadWindow();
  const log = opts.log ?? console.log;
  const omitted = { omittedSellers: 0, omittedBindings: 0, omittedDeals: 0 };
  // The newest gate answer of this run, saved with the run. A node that cannot be read gives none.
  let network: ServedNetwork | undefined;
  // A passed gate says nothing for a list built from another chain, or from one that was never recorded.
  const listChain = storedListChain();
  const noteAnswer = (answer: ServedCatalogChain): ServedCatalogChain => {
    if (answer.ok) { if (listChain === undefined || listChain === answer.chainIdentity) network = "configured"; }
    else if (answer.status === 409) network = "other";
    return answer;
  };
  // A refusal is recorded as a failed run, so the public status shows the catalog is not advancing.
  function refuse(error: string): never {
    const { lastSeenTxId } = loadScanState();
    finishScanRun(beginScanRun(lastSeenTxId, network), { ...omitted, toTx: lastSeenTxId, txs: 0, artifacts: 0, rejected: 0, error });
    throw new Error(error);
  }
  if (opts.startupCheck) {
    let startup: TestnetStartupCheck;
    try {
      startup = await opts.startupCheck();
    } catch {
      return refuse("refusing to start: startup check rejected");
    }
    if (!startup.ok) {
      if (startup.otherNetwork) network = "other";
      return refuse(`refusing to start: ${startup.reason}`);
    }
    log(`pinned chain ${startup.chainIdentity} confirmed`);
  }
  const served = noteAnswer(await servedCatalogChain(opts.nodeDeployment));
  if (!served.ok) return refuse(`catalog not updated: ${served.cause}`);
  if (served.warning) log(`node build warning: ${served.warning}`);
  // Reads made after the gate are saved only after the node is seen to serve the gated chain again.
  const chainChange = async (): Promise<string | null> => {
    const again = noteAnswer(await servedChainUnchanged(served.chainIdentity, opts.nodeDeployment));
    return again.ok ? null : `the served chain changed during the pass: ${again.cause}`;
  };
  let prior = loadStoredCatalog();

  // ── Passive discovery, incremental: walk latest → cursor, union into the
  //    accumulated scan state. Discoveries persist while the chain does; a
  //    changed chain identity or a confirmed large tip regression clears
  //    derived state before a genesis rescan. First run backfills the full history.
  let state = loadScanState();
  const resetThreshold = chainResetThreshold();
  let newest: ChainTip | null = null;
  let emptyTip = false;
  try {
    const tip = await readChainTip();
    // An empty reply is never numeric evidence for a reset or for discarding saved progress.
    if (tip.empty) emptyTip = true;
    else newest = tip;
  } catch {
    // The normal scan below retains the established fail-closed behaviour and
    // surfaces the node error. This preflight exists only for reset detection.
  }
  const tipRegressed = newest !== null && chainResetRequired(state, newest.id, resetThreshold);
  // CREATE checks above the node's newest transaction cannot belong to the history it serves now.
  const staleProgress = newest !== null && state.rigCreateProgress !== undefined && state.rigCreateProgress.throughTxId > newest.id;
  if (staleProgress) { delete state.rigCreateProgress; delete state.rigCreateRetries; } // The mark came with that progress.
  // CREATE checks that started again can end below the published position. Everything kept from the published
  // list still rests on its own block, so that block is checked besides theirs until a complete run replaces it.
  const progress = state.rigCreateProgress;
  const published = progress && progress.throughTxId < state.lastSeenTxId ? state.chainBlock : undefined;
  let lowerChecks = published && progress?.block.hash !== published.hash ? progress : undefined;
  // The newest saved block. The run goes on with it only when it is still in the served history.
  let savedBlock = published ?? progress?.block ?? state.chainBlock;
  // The position that block was saved with, kept because the run moves state.lastSeenTxId before it saves a block.
  const savedBlockTxId = published ? state.lastSeenTxId : progress?.throughTxId ?? state.lastSeenTxId;
  // One changed block proves a reset, also when the other one cannot be read.
  const checkHistory = async () => {
    const upper = savedBlock ? await checkSavedBlock(savedBlock, newest, served.firstBlockHash) : null;
    if (!lowerChecks || upper?.kind === "reset") return upper;
    const lower = await checkSavedBlock(lowerChecks.block, newest, served.firstBlockHash);
    return lower.kind === "same" ? upper : lower;
  };
  const verdict = tipRegressed ? null : await checkHistory();
  // Confirm admission before control migration, legacy sanitation or a reset can persist.
  const admissionChange = await chainChange();
  if (admissionChange) return refuse(`catalog not updated: ${admissionChange}`);
  const control = loadCatalogChain();
  const chainReplaced = control !== null && control.evidenceChain !== served.chainIdentity;
  const resetCause = chainReplaced ? "the node serves another chain than the recorded one"
    : tipRegressed ? `tip ${newest?.id} is more than ${resetThreshold} txs behind`
    : verdict?.kind === "reset" ? verdict.reason : null;
  const chainReset = resetCause !== null;
  if (!chainReset && verdict?.kind === "unknown") {
    // Nothing is cleared. The next run's far-below rule compares with this run's newest transaction.
    if (newest) saveScanState({ ...loadScanState(), lastChainTip: newest.id });
    return refuse(`catalog not updated: ${verdict.reason}`);
  }
  // Decide from the admitted snapshot before clearing readiness for this run.
  // An existing rig cursor can be past the CREATEs of previously refused Listings.
  // Older indexes may already have forgotten a CREATE after two misses.
  const recoverCreates = directoryRig() && !state.rigCreateRetries;
  const needsHistoryReplay = chainReset || !scanStateCurrent(state, served.chainIdentity, control) ||
    Boolean(recoverCreates || (directoryRig() && !state.rigListingCreates));
  if (chainReset) {
    const previousCursor = state.lastSeenTxId;
    try { state = resetCatalogChain(served.chainIdentity, chainReplaced, newest?.id ?? null); }
    catch (error) { return refuse(error instanceof Error ? error.message : String(error)); }
    prior = loadStoredCatalog();
    savedBlock = lowerChecks = undefined;
    log(`chain replacement detected: ${resetCause} cursor ${previousCursor}; ` +
      "cleared chain-derived cache and restarting from genesis");
  } else if (!control) {
    // Legacy withdrawals stay retained, but unproven name bindings and CREATE checks cannot seed this chain.
    // Persist sanitation before adoption so an interrupted replay cannot label the old map.
    state.programs = Object.create(null);
    delete state.rigCreateProgress;
    // The run records the served chain below; until it publishes, the stored list is not known to be from it.
    state.listChainUnknown = true;
    saveScanState(state);
    log("no chain is recorded for the cached state; replaying history from genesis");
  } else if (staleProgress) saveScanState(state);
  // The last complete pass checked every rig CREATE up to its cursor. A replay goes on from the newest saved
  // checks, but only when their block was checked above and they are not above a newest transaction it read.
  const positionChecks = state.chainBlock &&
    { throughTxId: state.lastSeenTxId, creates: state.rigListingCreates, owed: state.rigCreatesOwed };
  const savedChecks = recoverCreates ? undefined : state.rigCreateProgress ?? positionChecks;
  const checkedRigCreates = !needsHistoryReplay || (newest && savedChecks && savedChecks.throughTxId <= newest.id)
    ? savedChecks : undefined;
  if (needsHistoryReplay) state.bundleBindingOverflow = [];
  const configuredMax = Number(process.env.DACS_SCAN_MAX_TXS ?? 100000);
  const maxTxs = Number.isSafeInteger(configuredMax) && configuredMax > 0 ? configuredMax : 100000;
  const configuredOverlap = Number(process.env.DACS_SCAN_REPLAY_DEPTH ?? 2);
  const overlap = Number.isSafeInteger(configuredOverlap) && configuredOverlap >= 0 ? configuredOverlap : 2;
  const sinceTxId = needsHistoryReplay ? 0 : Math.max(0, state.lastSeenTxId - overlap);
  const runId = beginScanRun(sinceTxId, network);
  // The cursor as last saved: here, after any reset, and again below once the catalog commit has saved the
  // pass's cursor. Until then state.lastSeenTxId runs ahead of it in memory, so a failed run records this one.
  let savedCursor = state.lastSeenTxId;
  let scan: Awaited<ReturnType<typeof scanChain>> | undefined;
  // A restore can keep both the chain identity and the tip. Recheck the original
  // position before either save, including when a later block will replace it.
  const confirmHistory = async () => {
    const final = await checkHistory();
    const change = await chainChange();
    if (change) throw new Error(`catalog not updated: ${change}`);
    if (!final || final.kind === "same") return;
    if (final.kind === "reset") {
      revertChainReadWindow();
      savedCursor = resetCatalogChain(served.chainIdentity, false, null).lastSeenTxId;
    }
    throw new Error(`catalog not updated: ${final.reason}`);
  };
  try {
    // Provenance survives every failure; absence of readiness requires full replay next time.
    invalidateCatalogChain(served.chainIdentity);
    openChainReadWindow();
    const regs: (Registration & { discovered?: boolean })[] = [];
    const failedSellerClaims = new Set<string>();
    for (const raw of loadRegistrations()) {
      // The registration and its binding count are checked before any binding is verified;
      // admitted bindings are then verified one at a time.
      const rawBindings: unknown = raw?.bundleBindings;
      const admitted = Array.isArray(rawBindings) && rawBindings.length <= MAX_REGISTRATION_BUNDLE_BINDINGS ? rawBindings : undefined;
      let parsed = parseRegistration(admitted ? { ...raw, bundleBindings: [] } : raw);
      if (parsed.ok && admitted) {
        const bindings: BundleBinding[] = [];
        for (const binding of admitted) {
          const verified = await verifyBundleBinding(binding);
          if (verified) bindings.push(verified);
        }
        omitted.omittedBindings += admitted.length - bindings.length;
        parsed = parseRegistration({ ...raw, bundleBindings: bindings });
      }
      if (!parsed.ok) {
        if (typeof raw?.primaryClaim === "string") {
          const identity = canonicalDemosAgentClaim(raw.primaryClaim);
          if (identity) failedSellerClaims.add(identity);
        }
        omitted.omittedSellers++;
        const claim = typeof raw?.primaryClaim === "string" ? raw.primaryClaim.slice(0, 24) : "invalid claim";
        log(`seller indexing failed (${claim}), omitted from this catalog: ${parsed.error}`);
        continue;
      }
      // Verified before crawl data is merged in, which changes what the owner signed.
      regs.push({ ...parsed.value, ownerSigned: await ownerSignedRegistration(parsed.value),
        ...(raw.listingContentHashes && typeof raw.listingContentHashes === "object" && !Array.isArray(raw.listingContentHashes)
          ? { listingContentHashes: raw.listingContentHashes } : {}),
      });
    }
    state.verifiedRevocations ??= Object.create(null);
    state.bundleBindings ??= Object.create(null);
    state.bundleBindingOverflow ??= [];
    for (const [jobId, raw] of Object.entries(state.bundleBindings)) {
      const verified = (await Promise.all(raw.map((binding) => verifyBundleBinding(binding)))).filter((binding) => binding !== null);
      omitted.omittedBindings += raw.length - verified.length;
      state.bundleBindings[jobId] = catalogBundleBindings(verified).bindings;
    }
    // Registrations are untrusted carriage (BB-3). Re-verify on every ingest so
    // hand-edited or legacy persisted JSON cannot bypass the BB-4 gate.
    const registrationBindings = new Map<string, BundleBinding[]>();
    for (const reg of regs) {
      for (const binding of reg.bundleBindings ?? []) {
        const bindings = registrationBindings.get(binding.jobId) ?? [];
        bindings.push(binding);
        registrationBindings.set(binding.jobId, bindings);
      }
    }
    for (const [jobId, bindings] of registrationBindings) {
      const bounded = catalogBundleBindings([...ownArray(state.bundleBindings, jobId), ...bindings]);
      state.bundleBindings[jobId] = bounded.bindings;
      state.bundleBindingOverflow = [...new Set([
        ...state.bundleBindingOverflow,
        ...bounded.overflowKeys,
      ])].sort();
    }
    for (const seller of prior.sellers) for (const listing of seller.listings) {
      const locator = listing.revocation?.markerAnchor.locator;
      if (!locator) continue;
      const verified = state.verifiedRevocations[listing.contentHash] ?? [];
      if (!verified.includes(locator)) verified.push(locator);
      state.verifiedRevocations[listing.contentHash] = verified;
    }
    scan = await scanChain(null, { maxTxs, sinceTxId, retryLocators: loadRetryableArtifacts(), tipObservation: state.tipObservation,
      knownPrograms: new Map(Object.entries(state.programs)), checkedRigCreates,
      emptyTip: emptyTip && state.lastSeenTxId === 0 && !state.lastChainTip && !state.tipObservation && !state.rigCreateProgress });
    const rigListingCreates: Record<string, string> | undefined = scan.rigListingCreates &&
      Object.assign(Object.create(null), needsHistoryReplay ? undefined : state.rigListingCreates, scan.rigListingCreates);
    if (!scan.complete) {
      const reason = scan.scanError ? `chain scan failed before reaching its cursor: ${scan.scanError}` :
        `chain scan hit DACS_SCAN_MAX_TXS=${maxTxs} before reaching its cursor; increase the limit so the catalog cannot skip history`;
      if (scan.rigCreatesCheckedThrough === undefined) throw new Error(reason);
      // An upgrade replay can stop earlier than the published position.
      // Pair that partial cursor with its own block, never a later one.
      const through = scan.rigCreatesCheckedThrough;
      const lower = lowerChecks && through >= lowerChecks.throughTxId ? lowerChecks : undefined;
      const block = through < savedBlockTxId
        ? await blockToSave(scan.positionBlock, lower?.block, served.firstBlockHash, lower?.throughTxId)
        : await blockToSave(scan.positionBlock, savedBlock, served.firstBlockHash, savedBlockTxId);
      await confirmHistory();
      // Nothing is published: the next run walks history again and only skips the blocks read so far.
      // The window's writes are undone first, so that undoing them cannot undo this save.
      revertChainReadWindow();
      saveScanState({ ...loadScanState(), rigCreateRetries: true, rigCreateProgress: { throughTxId: scan.rigCreatesCheckedThrough, block,
        creates: rigListingCreates, owed: scan.rigCreatesOwed } });
      throw new Error(`${reason}; the index is still catching up. Listing CREATEs are checked up to transaction ` +
        `${scan.rigCreatesCheckedThrough} and the next run continues from there`);
    }
    const scanChainChange = await chainChange();
    if (scanChainChange) throw new Error(`catalog not updated: ${scanChainChange}`);
    // Before v9, cached deals could carry stale attribution, so they are rebuilt; later
    // entries are kept and the replay adds or refreshes each owner's entry.
    if (needsHistoryReplay && (state.schemaVersion ?? 0) < 9) state.deals = Object.create(null);
    if (rigListingCreates) {
      state.rigListingCreates = rigListingCreates;
      state.rigCreateRetries = true;
    }
    for (const [addr, owner] of scan.listings) state.listings[addr] = owner;
    for (const [key, deal] of scan.deals) {
      // Seller copies are matched within one scan window; keep the stored one when this window has none.
      const stored = Object.hasOwn(state.deals, key) ? state.deals[key] : undefined;
      if (!deal.sellerBundleRef && stored?.sellerBundleRef && stored.owners.seller === deal.owners.seller) {
        deal.sellerBundleRef = stored.sellerBundleRef;
      }
      state.deals[key] = deal;
    }
    state.programs ??= Object.create(null);
    for (const [key, address] of scan.programs) state.programs[key] = address;
    // A later duplicate invalidates prior automatic attribution too.
    for (const deal of Object.values(state.deals)) {
      const key = `0x${deal.owners.buyer.slice(-64)}\ndacs3:agreement:${deal.jobId}`;
      const bundleKey = `0x${deal.owners.buyer.slice(-64)}\ndacs5:bundle:${deal.jobId}`;
      if (state.programs[key] === null || state.programs[bundleKey] === null) {
        deal.owners.seller = "";
        delete (deal as { sellerFromAgreement?: string }).sellerFromAgreement;
      }
      // A deal without an attributed seller has no seller copy.
      if (!deal.owners.seller) delete deal.sellerBundleRef;
    }
    omitted.omittedBindings += scan.omittedBindings;
    // Every candidate is queued once, in arrival order, with the owner and stored value it was read
    // with. The value hash covers the signature envelope, which the content hash omits, so a marker
    // re-published with a corrected signature is examined again.
    const observed = new Map(scan.observations.map((observation) => [observation.locator, observation]));
    const storedValueHash = (data: Record<string, unknown> | undefined) => {
      const json = data ? boundedJson(data) : null;
      return json === null ? null : createHash("sha256").update(json, "utf8").digest("hex");
    };
    for (const [hash, addresses] of scan.revocations) {
      admitRevocationCandidates(hash, addresses.map((locator) =>
        ({ locator, owner: observed.get(locator)?.owner, contentHash: storedValueHash(observed.get(locator)?.data) })));
    }
    // A marker a confirmed CREATE carried to an unreadable anchor joins the candidate queue
    // under its signer, who sent that CREATE, as owner. The scan keeps only markers within the
    // artifact size bound; only those their declared signer really signed are admitted. The queue
    // holds the signer's own Listing until a read of the anchor returns a marker that settles it.
    for (const [hash, entries] of scan.unreadRevocationMarkers) {
      const carried = [];
      for (const entry of entries) {
        if (!await selfSignedListingRevocation(entry.marker)) continue;
        const owner = canonicalDemosAgentClaim(String((entry.marker.signature as Record<string, unknown>).signer))?.slice(-64);
        if (owner) carried.push({ locator: entry.locator, owner: `0x${owner}`, carried: true });
      }
      if (carried.length) admitRevocationCandidates(hash, carried);
    }
    for (const [jobId, bindings] of scan.bundleBindings) {
      const bounded = catalogBundleBindings([...ownArray(state.bundleBindings, jobId), ...bindings]);
      state.bundleBindings[jobId] = bounded.bindings;
      state.bundleBindingOverflow = [...new Set([
        ...state.bundleBindingOverflow,
        ...bounded.overflowKeys,
      ])].sort();
    }
    state.bundleBindingOverflow = [...new Set([
      ...state.bundleBindingOverflow,
      ...scan.bundleBindingOverflow,
    ])].sort();
    for (const observation of scan.observations) recordArtifact(observation);
    for (const failure of scan.failures) {
      const stable = failure.code === "STORAGE_NOT_FOUND" || failure.code === "STORAGE_NOT_PUBLIC" ||
        failure.code === "STORAGE_WITHDRAWAL_MARKER_ABSENT";
      recordArtifactFailure(failure.locator, failure.kind, failure.code, failure.message, stable ? 1 : 5);
    }
    // One bounded age-prune batch per pass keeps failure telemetry from growing
    // without limit (issue #51) while never becoming a blocking maintenance job.
    pruneFailureHistory();

    // SR-2: bounded historical walk over only unresolved bundle content. The
    // target fingerprint prevents permanently-unresolvable rows from causing a
    // full-history rescan on every indexing pass, while a changed/new target set
    // automatically starts a fresh resumable cycle.
    let anchorTargets = loadUnanchoredBundleTargets();
    const targetKey = (targets: ReadonlyMap<string, string>) => createHash("sha256")
      .update([...targets].sort(([a], [b]) => a.localeCompare(b)).map(([locator, hash]) => `${locator}:${hash}`).join("\n"))
      .digest("hex");
    let unresolvedKey = targetKey(anchorTargets);
    if (state.anchorBackfillTargetKey !== unresolvedKey) {
      state.anchorBackfillCursor = undefined;
      state.anchorBackfillComplete = false;
      state.anchorBackfillTargetKey = unresolvedKey;
    }
    if (anchorTargets.size > 0 && !state.anchorBackfillComplete) {
      try {
        const configuredBackfillMax = Number(process.env.DACS_ANCHOR_BACKFILL_MAX_TXS ?? 500);
        const configuredBackfillBudget = Number(process.env.DACS_ANCHOR_BACKFILL_BUDGET_MS ?? 10_000);
        const backfill = await scanConsensusAnchorBackfill(anchorTargets, {
          cursor: state.anchorBackfillCursor,
          maxTxs: configuredBackfillMax,
          budgetMs: configuredBackfillBudget,
        });
        const backfillChainChange = await chainChange();
        if (backfillChainChange) throw new Error(backfillChainChange);
        const updated = recordConsensusAnchors(backfill.observations);
        state.anchorBackfillCursor = backfill.nextCursor;
        state.anchorBackfillComplete = backfill.complete;
        anchorTargets = loadUnanchoredBundleTargets();
        unresolvedKey = targetKey(anchorTargets);
        state.anchorBackfillTargetKey = unresolvedKey;
        if (anchorTargets.size === 0) state.anchorBackfillComplete = true;
        log(`SR-2 anchor backfill: scanned ${backfill.txsScanned} tx(s), resolved ${updated}, ` +
          `${anchorTargets.size} bundle(s) remain${backfill.complete ? " (history exhausted)" : ""}`);
      } catch (error) {
        log(`SR-2 anchor backfill deferred: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (anchorTargets.size === 0) {
      state.anchorBackfillCursor = undefined;
      state.anchorBackfillComplete = true;
      state.anchorBackfillTargetKey = unresolvedKey;
    }
    const initialCursor = state.lastSeenTxId;
    // The earlier position stands only when this run found its block, or a later one, unchanged. Without that the
    // served history may end below it, and the position is what this scan covered, so nothing is skipped.
    const proven = savedBlock !== undefined && state.chainBlock !== undefined && savedBlock.number >= state.chainBlock.number;
    const nextCursor = proven ? Math.max(initialCursor, scan.highestTxId) : scan.highestTxId;
    if (nextCursor !== state.lastSeenTxId) {
      state.cursorAdvancedAt = Date.now();
    }
    // Seed upgraded state once so an already-frozen cursor becomes diagnosable
    // after the configured interval instead of remaining "unknown" forever.
    else state.cursorAdvancedAt ??= Date.now();
    state.lastSeenTxId = nextCursor;
    state.rigCreatesOwed = scan.rigCreatesOwed;
    delete state.rigCreateProgress;
    // This scan's observation, not a carried prior tip or the numeric resume cursor.
    state.lastChainTip = scan.chainTip;
    if (scan.tipObservation) state.tipObservation = scan.tipObservation;
    finishWithdrawalCarriageReplay();
    log(
      `chain scan: ${scan.txsScanned} new txs (cursor → ${state.lastSeenTxId}) — ` +
        `+${scan.listings.size} listing(s), +${scan.deals.size} deal(s); ` +
        `accumulated: ${Object.keys(state.listings).length} listing(s), ${Object.keys(state.deals).length} deal(s)`,
    );
    const known = new Set(regs.map((r) => r.primaryClaim));

    // Fold discovered listings/deals into synthetic registrations per seller.
    const discovered = new Map<string, Registration & { discovered: true }>();
    const sellerReg = (claim: string) => {
      if (known.has(claim)) return regs.find((r) => r.primaryClaim === claim)!;
      if (!discovered.has(claim)) {
        discovered.set(claim, {
          primaryClaim: claim,
          displayName: `agent ${claim.slice(-8)}`,
          listingAnchors: [],
          deals: [],
          discovered: true,
        });
      }
      return discovered.get(claim)!;
    };
    // Index from the ACCUMULATED state, not just this pass's window.
    mergeScannedListingAnchors(state.listings, sellerReg);
    for (const deal of Object.values(state.deals)) {
      if (!deal.owners.seller) continue; // unattributable — skip
      const reg = sellerReg(deal.owners.seller);
      reg.deals ??= [];
      const key = discoveredDealKey(deal.owners.buyer, deal.jobId);
      if (!reg.deals.some((d) => discoveredDealKey(d.owners.buyer, d.jobId) === key)) reg.deals.push(deal);
      const bindings = ownArray(state.bundleBindings, deal.jobId);
      if (bindings.length > 0) {
        reg.bundleBindings ??= [];
        const knownBindings = new Set(reg.bundleBindings.map((binding) => JSON.stringify(binding)));
        for (const binding of bindings) {
          const key = JSON.stringify(binding);
          if (!knownBindings.has(key)) {
            reg.bundleBindings.push(binding);
            knownBindings.add(key);
          }
        }
      }
    }
    // ── Channel 3: §6.3.5 well-known crawl (hash-bound per-agent indexes) ──
    const domains = loadDomains();
    const unresolvedWithdrawals = new Map<Registration, ReturnType<typeof collectUnresolvedWithdrawals>>();
    let crawlIncomplete = false;
    if (domains.length > 0) {
      const crawl = await (opts.crawlWellKnown ?? crawlDomains)(domains);
      crawlIncomplete = crawl.errors.length > 0;
      for (const e of crawl.errors) {
        let domain: string;
        try { domain = normalizeSubmittedDomain(e.domain); }
        catch { continue; /* An invalid legacy domain cannot identify an authenticated source. */ }
        recordWellKnownWithdrawalCheck(domain);
        log(`well-known: ${e.domain} — ${e.error}`);
      }
      for (const agent of crawl.agents) {
        await ingestWellKnownRevocations(agent, state.rigListingCreates);
        const reg = sellerReg(agent.seller) as Registration & { wellKnownDomains?: string[]; discovered?: boolean };
        // agent.json is unsigned: its name never replaces one the owner signed.
        if (agent.displayName && !reg.ownerSigned && reg.displayName.startsWith("agent ")) reg.displayName = agent.displayName;
        const unresolved = collectUnresolvedWithdrawals(agent, unresolvedWithdrawals.get(reg));
        for (const anchor of agent.listingAnchors) {
          // A revoked or incomplete row can carry a marker, but cannot introduce an
          // active offer. Authenticated unresolved sources create holds; unsigned
          // carriage must first resolve a verified tombstone. Independent active
          // registrations, chain observations and complete mirrors remain usable.
          if (!reg.listingAnchors.includes(anchor)) {
            const retained = retainedListingRevocation(agent.contentHashes[anchor]);
            if (!agent.activeListingAnchors.includes(anchor) && !wellKnownWithdrawalProvenance(agent) &&
                canonicalDemosAgentClaim(retained?.sellerPrimaryClaim ?? "") !== agent.seller) {
              unresolved.anchors.add(anchor);
              continue;
            }
            reg.listingAnchors.push(anchor);
            const declaredHash = agent.contentHashes[anchor];
            if (declaredHash) {
              reg.listingContentHashes ??= {};
              reg.listingContentHashes[anchor] = declaredHash;
            }
          }
        }
        unresolvedWithdrawals.set(reg, unresolved);
        reg.wellKnownDomains = [...new Set([...(reg.wellKnownDomains ?? []), agent.domain])];
        if (agent.bundleBindings.length > 0) {
          reg.bundleBindings ??= [];
          const carried = catalogBundleBindings([...reg.bundleBindings, ...agent.bundleBindings]);
          reg.bundleBindings = carried.bindings;
          for (const binding of carried.bindings) {
            const accumulated = catalogBundleBindings([...ownArray(state.bundleBindings, binding.jobId), binding]);
            state.bundleBindings[binding.jobId] = accumulated.bindings;
            state.bundleBindingOverflow = [...new Set([
              ...state.bundleBindingOverflow,
              ...carried.overflowKeys,
              ...accumulated.overflowKeys,
            ])].sort();
          }
        }
        log(`well-known: ${agent.domain} → ${agent.seller.slice(0, 30)}… (+${agent.listingAnchors.length} anchor(s), ` +
          `+${agent.bundleBindings.length} bundle binding(s), index hash ✓)`);
      }
    }
    // A seller known only through the crawl may have lost every pointer in this pass.
    if (crawlIncomplete) for (const seller of prior.sellers) {
      if (seller.discovered && (seller.listings.length || seller.heldListingVersions?.length ||
          seller.unlistedListingVersions?.length)) sellerReg(seller.primaryClaim);
    }
    const allRegs = [...regs, ...discovered.values()];

    const sellers = [];
    const indexedHashesBySeller = new Map<string, string[]>();
    for (const reg of allRegs) {
      const before = prior.sellers.find((s) => s.primaryClaim === reg.primaryClaim);
      mergeUnresolvedWithdrawals(reg, before, unresolvedWithdrawals.get(reg));
      log(`indexing ${reg.displayName} (${reg.primaryClaim.slice(0, 24)}…)`);
      // Fail closed per seller: one that cannot be indexed is left out of this pass, never the whole catalog.
      const record = await indexRegistration(reg, before, opts.resolveIdentities, opts.resolveRecipe, (kind, count) => {
        if (kind === "bindings") omitted.omittedBindings += count;
        else omitted.omittedDeals += count;
      }, undefined, opts.commitment, state, needsHistoryReplay, (refusal) => {
        // A job id is external signed text. It is logged as a JSON string in printable ASCII, so one refusal is one line.
        const jobId = JSON.stringify(refusal.jobId).replace(/[^\x20-\x7e]/g,
          (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
        log(`  bundle refused: job ${jobId} ${refusal.role} copy at ${refusal.locator}: ${refusal.reason}`);
      }, scan.settledWrites, crawlIncomplete).then((record) => {
        // Collect by identity, then exclude failures after ALL registrations. A
        // successful duplicate must not authorize pruning a failed sibling.
        const hashes = indexedHashesBySeller.get(reg.primaryClaim) ?? [];
        hashes.push(...[before, record].flatMap((seller) => seller ? [
          ...seller.listings.map((listing) => listing.contentHash),
          ...(seller.heldListingVersions ?? []).map((listing) => listing.contentHash),
        ] : []));
        indexedHashesBySeller.set(reg.primaryClaim, hashes);
        return record;
      }).catch((error: unknown) => {
        throwIfInfrastructureError(error);
        omitted.omittedSellers++;
        failedSellerClaims.add(reg.primaryClaim);
        const reason = error instanceof Error ? error.message.slice(0, 200) : "unknown error";
        log(`  seller indexing failed (${reg.primaryClaim.slice(0, 24)}…), omitted from this catalog: ${reason}`);
        return null;
      });
      if (!record) continue;
      record.discovered = (reg as { discovered?: boolean }).discovered ?? false;
      record.wellKnownDomains = (reg as { wellKnownDomains?: string[] }).wellKnownDomains;
      log(
        `  listings=${record.listings.length} cci=${record.cci.length} deals=${record.deals.length} ` +
          `verified=${record.deals.filter((d) => d.refsVerified).length} completed=${record.reputation.completed}`,
      );
      sellers.push(record);
    }
    const successfullyIndexedHashes = [...indexedHashesBySeller]
      .filter(([claim]) => !failedSellerClaims.has(claim))
      .flatMap(([, hashes]) => hashes);

    const generatedAt = Date.now();
    const fixtureSeeds = loadFixtureSeeds();
    const catalogSellers = fixtureSeeds.includes("counterparty-evidence")
      ? upsertCounterpartyEvidenceSeller(sellers, generatedAt)
      : sellers;
    if (fixtureSeeds.includes("counterparty-evidence")) {
      log("fixture: Counterparty Evidence Desk preserved");
    }

    for (const seller of catalogSellers) for (const listing of seller.listings) {
      const locator = listing.revocation?.markerAnchor.locator;
      if (!locator) continue;
      const verified = state.verifiedRevocations[listing.contentHash] ?? [];
      if (!verified.includes(locator)) verified.push(locator);
      state.verifiedRevocations[listing.contentHash] = verified;
    }
    state.reachabilityCursor = await refreshReachabilityHints(catalogSellers, prior.sellers, {
      cursor: state.reachabilityCursor,
    });
    state.chainBlock = await blockToSave(scan.positionBlock, savedBlock, served.firstBlockHash, savedBlockTxId);
    await confirmHistory();
    // A failed crawl hides the pointers only it discovers; absence from an incomplete pass is not removal.
    const completedScan = scan;
    commitChainReadWindow(() => {
      if (!crawlIncomplete) pruneListingRejections(allRegs);
      const completedAt = Date.now();
      publishCatalogChain({ catalogVersion: "1", generatedAt, sellers: catalogSellers,
        scanProgress: { cursor: state.lastSeenTxId, tip: completedScan.observedTip,
          lag: completedScan.observedTip === null ? null : Math.max(0, completedScan.observedTip - state.lastSeenTxId),
          // After a reset the prior catalog's time describes the old cursor, not this one. Only a reset
          // or an unproven earlier position moves the cursor back, so a published cursor past this one
          // means either, in this pass or in an earlier one that failed before it published. A re-pin empties
          // the catalog, so after a failed re-pin there is no prior time to carry.
          cursorAdvancedAt: nextCursor > initialCursor || chainReset ||
            (prior.scanProgress?.cursor ?? -1) > state.lastSeenTxId
            ? state.cursorAdvancedAt ?? null
            : prior.scanProgress?.cursorAdvancedAt ?? null,
          lastSuccessfulFullScanAt: completedAt, fromTx: sinceTxId } }, state, served.chainIdentity, !crawlIncomplete,
        omitted.omittedSellers > 0 ? successfullyIndexedHashes : undefined);
      // The list saved here was built from the configured chain, whatever the one before it was built from.
      finishScanRun(runId, { ...omitted, network: "configured", toTx: state.lastSeenTxId, chainTip: completedScan.chainTip, txs: completedScan.txsScanned,
        artifacts: completedScan.observations.length, rejected: completedScan.failures.length });
    });
    savedCursor = state.lastSeenTxId;

    log(`catalog written: ${catalogSellers.length} seller(s)`);
    return { sellers: catalogSellers.length, newTxs: scan.txsScanned, cursor: state.lastSeenTxId };
  } catch (error) {
    revertChainReadWindow();
    finishScanRun(runId, { ...omitted, network, toTx: savedCursor, chainTip: scan?.chainTip,
      txs: scan?.txsScanned ?? 0, artifacts: scan?.observations.length ?? 0, rejected: scan?.failures.length ?? 0,
      error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

/** Total node reads spent resolving one domain's withdrawal carriage per pass. */
export const WELL_KNOWN_WITHDRAWAL_READS_PER_PASS = 32;

/** Authenticate the listing publisher before letting discovery carriage affect RB-4. */
export async function ingestWellKnownRevocations(agent: WellKnownAgent, creates?: Record<string, string>): Promise<void> {
  const domain = normalizeSubmittedDomain(agent.domain);
  const provenance = wellKnownWithdrawalProvenance(agent);
  if (provenance) {
    // Binding resolution has not happened yet. Keep it seller-scoped until a
    // verified listing read (here or in indexRegistration) establishes ownership.
    if (!recordWellKnownWithdrawalCheck(domain, agent.seller, agent.withdrawalHashes,
      agent.incompleteWithdrawalHashes ?? [],
      agent.withdrawalIndex, agent.revocations, provenance, agent.contentHashes)) return;
  } else recordWellKnownWithdrawalCheck(domain);

  const byHash = new Map<string, typeof agent.revocations>();
  for (const binding of new Map(agent.revocations.map((binding) => [revocationBindingKey(binding), binding])).values()) {
    const group = byHash.get(binding.listingContentHash) ?? [];
    group.push(binding);
    byHash.set(binding.listingContentHash, group);
  }
  const jobs = [...new Set(agent.listingAnchors)].flatMap((anchor) => {
    const bindings = byHash.get(agent.contentHashes[anchor]) ?? [];
    return bindings.map((binding) => ({ anchor, binding }));
  });
  if (!jobs.length) return;
  const indexHash = agent.withdrawalIndex?.hash ?? "";
  let cursor = loadWithdrawalCursor(domain, agent.seller, indexHash) % jobs.length;
  let reads = 0;
  const exhausted = Symbol("withdrawal read budget exhausted");
  const cache = new Map<string, AnchorRead>();
  const read = async (locator: string): Promise<AnchorRead> => {
    const cached = cache.get(locator);
    if (cached) return cached;
    if (reads >= WELL_KNOWN_WITHDRAWAL_READS_PER_PASS) throw exhausted;
    reads++;
    let result = await readAnchorResult(locator);
    // One transient read may recover within the pass. Missing unsigned markers
    // cannot authenticate an alleged publisher and never create pending work.
    if (result.status === "unavailable" && reads < WELL_KNOWN_WITHDRAWAL_READS_PER_PASS) {
      reads++;
      result = await readAnchorResult(locator);
    }
    cache.set(locator, result);
    return result;
  };
  const listings = new Map<string, VerifiedListing | null>();
  const markers = new Map<string, Awaited<ReturnType<typeof findValidListingRevocation>>>();
  let examined = 0;
  try {
    for (; examined < jobs.length; examined++, cursor = (cursor + 1) % jobs.length) {
      const { anchor, binding } = jobs[cursor];
      const anchored = await read(anchor);
      if (anchored.status !== "present") continue;
      if (!listings.has(anchor)) {
        const result = await verifyAnchoredListingResult(anchored.record, anchor, creates?.[anchor]).catch(() => null);
        listings.set(anchor, result?.ok ? result.value : null);
      }
      const listing = listings.get(anchor);
      if (!listing || listingBindingRejection(listing.sellerClaim, anchored.record.owner, agent.seller) ||
          listing.contentHash !== agent.contentHashes[anchor]) continue;
      const id = listing.scope.listingId ?? listing.scope.serviceId;
      const version = listing.scope.listingVersion ?? listing.scope.version ?? 1;
      if (binding.sellerPrimaryClaim !== revocationSellerClaim(listing) || binding.listingContentHash !== listing.contentHash ||
          binding.listingId !== id || binding.listingVersion !== version) continue;
      if (provenance) {
        admitRevocationCandidates(listing.contentHash, [{ locator: binding.markerAnchor.locator }]);
      } else {
        // publicEndpoint is a self-claim, never authority over unresolved hints.
        // Standard unsigned indexes can still carry independently verified markers.
        const key = JSON.stringify([listing.contentHash, binding.markerAnchor.locator]);
        if (!markers.has(key)) markers.set(key,
          await findValidListingRevocation([binding.markerAnchor.locator], listing, Number(version),
            async (locator) => { const result = await read(locator); return result.status === "present" ? result.record.data : null; }));
        const found = markers.get(key);
        if (found && found.markerContentHash === binding.markerContentHash && found.logicalAddress === binding.logicalAddress) {
          const marker = cache.get(binding.markerAnchor.locator);
          if (marker?.status === "present") retainListingRevocation(found, marker.record.data);
          admitRevocationCandidates(listing.contentHash, [{ locator: binding.markerAnchor.locator }]);
        }
      }
    }
  } catch (error) {
    if (error !== exhausted) throw error;
  } finally {
    saveWithdrawalCursor(domain, agent.seller, indexHash, cursor);
  }
}
