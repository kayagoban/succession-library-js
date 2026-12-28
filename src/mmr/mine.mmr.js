// REFERENCE COPY — the MMR-shaped implementation as it stood before the
// vanilla migration (git 5647f42). Not imported by the library and not
// reachable from the barrel. Kept beside the vanilla code so the two can be
// read together while the vanilla sign path is being finished.
//
// The imports below point at the pre-migration module paths; they will not
// resolve as-is (mmr-js is not a dependency of this branch).
//
// succession-library-js — schedule mining: the computeRoot oracle driving,
// the one-call xpub mine, and the graft dry-run.
// Extracted from PQSidecar plugin/src/succession_library.js (Dec 26 2026).

import { ethers, HDNodeWallet } from "ethers";
import { DEFAULT_CHUNK, MESSAGE_LANE_ROOT } from "./config.js";
import { deriveScheduleAddressesStream } from "./lanes.js";

/// THE DEPLOY MINE: mnemonic → schedule (root, width, peaks, addresses).
/// Composes the lane derivation and the contract's own computeRoot driven
/// off-chain via eth_call (buildScheduleArtifact, chunked per the CHUNK LAW).
/// No merkle math lives here: the contract IS the reference.
///
///   computeRootAddress — a SerialRootBuilder on the chain being mined
///     (the SuccessionRegistry is one; so is any SerialRootBuilder vessel).
///   count              — number of addresses to mine.
///
/// Returns the full transport artifact (buildScheduleArtifact's shape) plus
/// `durationMs`. The caller persists it (serializeArtifact) and feeds
/// root/width into the deployment inscription.
export async function mineSchedule(
  provider,
  computeRootAddress,
  mnemonic,
  {
    count,
    chunkSize = DEFAULT_CHUNK,
    laneRoot = MESSAGE_LANE_ROOT,
    onProgress = null,
    abortSignal = null, // OPTIONAL AbortSignal — checked between chunks (the in-page kill)
  } = {}
) {
  if (!mnemonic) throw new Error("mineSchedule: mnemonic required");
  // The count is the CALLER'S decision (LOCALNET fixture 8 / Sepolia year
  // 54,750). A silent default here is how the CPU died on Dec 19: the
  // genesis screen passed no count and got a year's worth on a popup
  // thread. Refuse to guess.
  if (count === undefined) throw new Error("mineSchedule: count required (the number of leaves to mine)");
  if (!Number.isFinite(count) || count <= 0) throw new Error("mineSchedule: positive count required");
  const t0 = Date.now();
  onProgress?.({ phase: "derive", done: 0, total: count, ms: 0 });
  // THE STREAMING COMPOSITION (project order, Dec 19): the fold PULLS
  // addresses from the derive as they are mined — no barrier, one worker,
  // the phases overlap. The full leaf list is collected WHILE folding (the
  // artifact's transport shape keeps its addresses/paths arrays).
  const derived = [];
  const artifact = await buildScheduleArtifact(provider, computeRootAddress,
    (async function* () {
      for await (const leaf of deriveScheduleAddressesStream(mnemonic, count, { laneRoot })) {
        derived.push(leaf);
        yield leaf;
      }
    })(),
    {
      chunkSize, laneRoot, optsTotal: count,
      onProgress: (p) => onProgress?.({ phase: "fold", done: p.done, total: p.total, ms: Date.now() - t0 }),
    });
  artifact.addresses = derived.map((a) => a.address);
  artifact.paths = derived.map((a) => a.path);
  return { ...artifact, durationMs: Date.now() - t0 };
}

// ---------------------------------------------------------------------------
// V-b. THE PLUGIN-MAKER'S ONE-CALL MINE (project order, Dec 19): XPUB IN,
// ARTIFACT OUT. One function; chunking, lane shape, and oracle driving are
// OURS, never the integrator's.
// ---------------------------------------------------------------------------
export async function mineFromXpub(
  provider,
  computeRootAddress,
  xpub,
  {
    count,                        // REQUIRED — positive, finite
    laneRoot = MESSAGE_LANE_ROOT,
    chunkSize = null,             // null = automatic (per-chain policy)
    rpcUrl = null,                // the provider's endpoint — feeds autoChunk
                                  // (ethers v6 hides it from the provider; the
                                  // CALLER knows it: pass it, don't sniff)
    onDeviceCheck = null,         // async ({path, address}) -> bool, OPTIONAL provenance gate
    onProgress = null,
    abortSignal = null,           // OPTIONAL AbortSignal — the in-page kill (ledger lane)
  } = {}
) {
  if (!xpub || typeof xpub !== "string" || !/^(xpub|tpub)/.test(xpub))
    throw new Error("mineFromXpub: xpub required (base58 'xpub…'/'tpub…' string)");
  if (count === undefined) throw new Error("mineFromXpub: count required (the caller owns the horizon — CPU-loop law)");
  if (!Number.isFinite(count) || count <= 0) throw new Error("mineFromXpub: positive count required");
  const t0 = Date.now();
  // The parent node IS the xpub (public derivation only — the hardened
  // stem is baked into the device export; the leaves are its children).
  // LANE SHAPE (§V's paid-for scar): the blessed lane is
  // m/44'/60'/23571113'/0/i — the stem is FULLY HARDENED, but the account
  // 0 and leaf i are NON-hardened, and an xpub can only derive
  // non-hardened children. So the device export ends at the stem, and the
  // helper derives 0 once (fam), then i per leaf — never the caller.
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const parent = stem.deriveChild(0);
  // OPTIONAL provenance gate (the verifyParentNode law, caller opt-in):
  // before trusting the bulk derivation, let the caller confirm the first
  // leaves against their device. Any false verdict aborts the mine.
  if (onDeviceCheck) {
    for (let i = 0; i < 3; i++) {
      const path = `${laneRoot}${i}`;
      const addr = parent.deriveChild(i).address;
      const ok = await onDeviceCheck({ path, address: addr });
      if (!ok) throw new Error(`mineFromXpub: device rejected ${path} (${addr}) — refusing to mine`);
    }
    onProgress?.({ phase: "provengate", done: 3, total: count, ms: Date.now() - t0 });
  }
  // STREAMING FOLD (project order, Dec 19 — the pull-based mine): the
  // fold PULLS each leaf from the derive generator the moment it exists.
  // The barrier between the phases is gone: folding starts at leaf 0, the
  // derive refills the buffer between awaits (the fold is RPC-await-bound,
  // so the derive's CPU fills the idle), and the full list is collected
  // WHILE folding (the artifact keeps its addresses/paths arrays).
  onProgress?.({ phase: "derive", done: 0, total: count, ms: 0 });
  const collected = [];
  const leafStream = (async function* () {
    for (let i = 0; i < count; i++) {
      if (abortSignal?.aborted) throw new Error("mine aborted");
      const leaf = { path: `${laneRoot}${i}`, address: parent.deriveChild(i).address };
      collected.push(leaf);
      yield leaf;
      if ((i + 1) % 4000 === 0) {
        onProgress?.({ phase: "derive", done: i + 1, total: count, ms: Date.now() - t0 });
        await new Promise((r) => setTimeout(r, 0)); // yield: popup/UI stays live
      }
    }
    onProgress?.({ phase: "derive", done: count, total: count, ms: Date.now() - t0 });
  })();
  const artifact = await buildScheduleArtifact(provider, computeRootAddress, leafStream,
    { chunkSize: chunkSize ?? autoChunk(rpcUrl), laneRoot, optsTotal: count, abortSignal, onProgress: (p) => onProgress?.({ phase: "fold", done: p.done, total: p.total, ms: Date.now() - t0 }) });
  artifact.addresses = collected.map((a) => a.address);
  artifact.paths = collected.map((a) => a.path);
  return { ...artifact, durationMs: Date.now() - t0 };
}

// Per-chain fold chunk policy (CHUNK LAW, §403).
function autoChunk(rpcUrl) {
  try {
    const u = new URL(rpcUrl || "");
    if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return DEFAULT_CHUNK; // see NOTE
  } catch { /* opaque URL: fall through to the safe default */ }
  return DEFAULT_CHUNK;
}

/// Build the schedule root by driving the deployed skeleton's pure
/// computeRoot via eth_call, chunked. Mutates nothing on-chain. Returns
/// the full transport artifact (persist with serializeArtifact).
///
/// HARDWARE-AGNOSTIC: takes ALREADY-DERIVED addresses — it never touches
/// a device. Whatever hardware (or mock) produced them is invisible here.
export async function buildScheduleArtifact(
  provider,
  computeRootAddress,
  derivedAddresses,
  {
    chunkSize = DEFAULT_CHUNK,
    laneRoot = MESSAGE_LANE_ROOT,
    deployHeight = null, // set at deployment — the prover's anchor block
    optsTotal = null,   // the KNOWN denominator when derivedAddresses is a stream (an iterator has no length; the caller does — the BAR LAW: total is never fabricated from done)
    onProgress = null,
    abortSignal = null, // OPTIONAL AbortSignal — checked between chunks (the in-page kill)
  } = {}
) {
  const abi = [
    "function computeRoot(bytes32 root, uint256 width, bytes32[] peaks, address[] newAddresses) pure returns (bytes32, uint256, bytes32[])",
  ];
  const oracle = new ethers.Contract(computeRootAddress, abi, provider);

  let root = ethers.ZeroHash;
  let width = 0n;
  let peaks = [];
  const t0 = Date.now();
  // THE PULL-BASED FOLD (project order, Dec 19): derivedAddresses may be
  // an ARRAY (all callers existing) or an ASYNC ITERATOR (the streaming
  // mine) — both consumed chunk-by-chunk through the same sequential
  // computeRoot carrier. The fold pulls from the derive; nothing waits for
  // the full list. `done` is the cumulative fold count and only moves
  // forward (the past-100% lesson: the bar climbs once).
  const isIterator = typeof derivedAddresses[Symbol.asyncIterator] === "function";
  const total = isIterator ? (optsTotal ?? done) : derivedAddresses.length;
  let done = 0;
  let buf = [];
  const flush = async (chunkLeaves) => {
    const chunk = chunkLeaves.map((a) => a.address);
    [root, width, peaks] = await oracle.computeRoot(root, width, peaks, chunk, { gasLimit: 29_000_000 });
    // ethers' Result is a READ-ONLY proxy array; feeding it back as the
    // next call's argument mutates-then-dies. Copy to a plain array.
    peaks = Array.from(peaks);
    done += chunk.length;
    onProgress?.({ done, total: total ?? done, ms: Date.now() - t0 });
  };
  if (isIterator) {
    for await (const leaf of derivedAddresses) {
      if (abortSignal?.aborted) throw new Error("mine aborted");
      buf.push(leaf);
      if (buf.length >= chunkSize) await flush(buf.splice(0, chunkSize));
    }
    if (buf.length) await flush(buf);
  } else {
    for (let off = 0; off < derivedAddresses.length; off += chunkSize) {
      if (abortSignal?.aborted) throw new Error("mine aborted");
      await flush(derivedAddresses.slice(off, off + chunkSize));
    }
  }
  // THE ARTIFACT NEEDS THE FULL ADDRESS LIST (paths + addresses ride the
  // transport blob) — so the streaming path collects as it folds. Memory
  // matches the old shape; only the TIMING changed: folding started at
  // leaf 0, not at leaf 657k.
  return {
    version: 1,
    lane: laneRoot,
    deployHeight,
    root,
    width: Number(width),
    peaks: peaks.map((p) => p),
    addresses: null, // set by the streaming composer below (or by callers who have the list)
    paths: null,
    builtAt: new Date().toISOString(),
    chunkSize,
  };
}

/// The plugin computes the NEW root for a graft off-chain (dry-run) and
/// the artifact records both sides: what the wallet's root WAS (for the
/// fold call's calldata) and what it BECOMES.
export async function graftArtifact(
  provider,
  computeRootAddress,
  currentArtifact,
  newAddresses, // [{path,address}], window order continuing the schedule
  { chunkSize = DEFAULT_CHUNK, walletAddress = null, onProgress = null } = {}
) {
  if (newAddresses.length > chunkSize) {
    // graft batches ride transact() — they must fit ONE tx, so a graft
    // is one chunk by definition. Splitting silently would lie about it.
    throw new Error(`graft batch (${newAddresses.length}) exceeds tx-sized chunk (${chunkSize}); split into multiple grafts`);
  }
  // STALENESS GUARD: the artifact's parent triple must bag to the wallet's
  // CURRENT root — if the wallet moved since this artifact was taken, the
  // fold's rollUp guard would revert on-chain (caught by the net) and the
  // error would be opaque. Detect stale artifacts here, legibly.
  if (walletAddress) {
    const wallet = new ethers.Contract(walletAddress,
      ["function serialRoot() view returns (bytes32)"], provider);
    const live = await wallet.serialRoot();
    if (live !== currentArtifact.root) {
      throw new Error(`stale artifact: wallet root ${live} != artifact parent ${currentArtifact.root} — rebuild the artifact from the live chain before grafting`);
    }
  }
  const abi = [
    "function computeRoot(bytes32 root, uint256 width, bytes32[] peaks, address[] newAddresses) pure returns (bytes32, uint256, bytes32[])",
  ];
  const oracle = new ethers.Contract(computeRootAddress, abi, provider);
  const [newRoot, newWidth, newPeaks] = await oracle.computeRoot(
    currentArtifact.root, currentArtifact.width, currentArtifact.peaks,
    newAddresses.map((a) => a.address), { gasLimit: 29_000_000 },
  );
  return {
    version: 1,
    kind: "graft",
    lane: currentArtifact.lane,
    parentRoot: currentArtifact.root,
    parentWidth: currentArtifact.width,
    parentPeaks: currentArtifact.peaks,
    newRoot,
    newWidth: Number(newWidth),
    newPeaks: newPeaks.map((p) => p),
    addresses: newAddresses.map((a) => a.address),
    paths: newAddresses.map((a) => a.path),
    createdAt: new Date().toISOString(),
  };
}
