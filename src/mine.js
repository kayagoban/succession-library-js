// succession-library-js — schedule mining: the computeRoot oracle driving,
// the one-call xpub mine, and the artifact build.
//
//   leaf hash   = keccak256( keccak256( abi.encode(["address"], [addr]) ) )
//   branch hash = keccak256( concat( sorted(a, b) ) )
//   root        = the single top hash of the fixed-order level fold
//
// A schedule's width is a power of two and its root is a single value. It is
// mined whole; a longer schedule is re-mined and replaced, not extended.
// The contract's computeRoot is called ONCE over the leaf set:
//   computeRoot(bytes32[] leafHashes) pure returns (bytes32)
// The leaf hashes are the double-keccak hashes of the derived addresses.

import { ethers } from "ethers";
import { DEFAULT_CHUNK, MESSAGE_LANE_ROOT } from "./config.js";
import { deriveScheduleAddressesStream, windowStartJS } from "./lanes.js";
import { merkle_leafHash as merkleLeafHash } from "./merkle/tree.js";
import { foldCoordinator, foldCoordinatorInThread } from "./fold-coordinator.js";
import { makeLeanArtifactFast } from "./artifact.js";

/// The contract's single-shot fold signature (SerialRootBuilder.computeRoot).
const COMPUTE_ROOT_ABI = [
  "function computeRoot(bytes32[] leafHashes) pure returns (bytes32)",
];

/// Width invariant: a power of two, at least 1.
function assertWidth(width) {
  if (!Number.isInteger(width) || width < 1)
    throw new Error(`mine: width must be a positive integer (got ${width})`);
  if ((width & (width - 1)) !== 0)
    throw new Error(`mine: width ${width} is not a power of two — pick 2^n keys`);
  return width;
}

/// THE DEPLOY MINE: mnemonic → schedule (root, width, addresses).
/// Composes the lane derivation and the contract's own computeRoot driven
/// off-chain via eth_call. No merkle math lives here: the contract IS the
/// reference; the leaf recipe is merkle/tree.js.
///
///   computeRootAddress — a SerialRootBuilder on the chain being mined
///     (the SuccessionRegistry is one; so is any SerialRootBuilder vessel).
///   count              — number of addresses to mine (a power of two).
export async function mineSchedule(
  provider,
  computeRootAddress,
  mnemonic,
  {
    count,
    chunkSize = DEFAULT_CHUNK,
    laneRoot = MESSAGE_LANE_ROOT,
    scheduleOrigin,
    validityWindow,
    onProgress = null,
    abortSignal = null,
  } = {}
) {
  if (!mnemonic) throw new Error("mineSchedule: mnemonic required");
  if (count === undefined) throw new Error("mineSchedule: count required (the number of leaves to mine)");
  if (scheduleOrigin == null || validityWindow == null)
    throw new Error("mineSchedule: scheduleOrigin and validityWindow required (the block clock names the leaf)");
  assertWidth(count);
  const t0 = Date.now();
  onProgress?.({ phase: "derive", done: 0, total: count, ms: 0 });
  const derived = [];
  const artifact = await buildScheduleArtifact(provider, computeRootAddress,
    (async function* () {
      for await (const leaf of deriveScheduleAddressesStream(mnemonic, count, { laneRoot, scheduleOrigin, validityWindow })) {
        if (abortSignal?.aborted) throw new Error("mine aborted");
        derived.push(leaf);
        yield leaf;
      }
    })(),
    {
      laneRoot, scheduleOrigin, validityWindow, optsTotal: count,
      onProgress: (p) => onProgress?.({ phase: "fold", done: p.done, total: p.total, ms: Date.now() - t0 }),
    });
  artifact.addresses = derived.map((a) => a.address);
  artifact.paths = derived.map((a) => a.path);
  return { ...artifact, durationMs: Date.now() - t0 };
}

/// THE PLUGIN-MAKER'S ONE-CALL MINE: XPUB IN, ARTIFACT OUT. One function;
/// lane shape, oracle driving and the leaf recipe are OURS, never the
/// integrator's.
export async function mineFromXpub(
  provider,
  computeRootAddress,
  xpub,
  { count, laneRoot = MESSAGE_LANE_ROOT, scheduleOrigin, validityWindow, onProgress = null, abortSignal = null } = {}
) {
  if (!xpub) throw new Error("mineFromXpub: xpub required");
  if (count === undefined) throw new Error("mineFromXpub: count required (the number of leaves to mine)");
  if (scheduleOrigin == null || validityWindow == null)
    throw new Error("mineFromXpub: scheduleOrigin and validityWindow required (the block clock names the leaf)");
  assertWidth(count);
  const t0 = Date.now();
  onProgress?.({ phase: "derive", done: 0, total: count, ms: 0 });
  return await buildScheduleArtifact(provider, computeRootAddress,
    deriveXpubAddresses(xpub, count, scheduleOrigin, validityWindow),
    { laneRoot, scheduleOrigin, validityWindow, optsTotal: count, onProgress: (p) => onProgress?.({ phase: "fold", ...p, ms: Date.now() - t0 }) });
}

/// Derive the schedule's addresses from the lane stem xpub (the xpub mine's
/// leaf source): the leaf for window i is the height windowStart(i).
async function* deriveXpubAddresses(xpub, count, scheduleOrigin, validityWindow) {
  if (scheduleOrigin == null || validityWindow == null)
    throw new Error("deriveXpubAddresses: scheduleOrigin and validityWindow required (the block clock names the leaf)");
  const { HDNodeWallet } = await import("ethers");
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  for (let i = 0; i < count; i++) {
    const h = windowStartJS(scheduleOrigin, validityWindow, i);
    yield { path: `m/0/${h}`, address: stem.deriveChild(0).deriveChild(h).address };
  }
}

/// Build the schedule root by driving the contract's single-shot computeRoot
/// via eth_call. Mutates nothing on-chain. Returns the transport artifact
/// (persist with serializeArtifact, or wrap it with makeLeanArtifact).
///
/// HARDWARE-AGNOSTIC: takes ALREADY-DERIVED addresses — never touches a
/// device. `derivedAddresses` may be an array of {address} or a stream of
/// them. The fold is one oracle call over the double-keccak leaf hashes.
export async function buildScheduleArtifact(
  provider,
  computeRootAddress,
  derivedAddresses,
  {
    laneRoot = MESSAGE_LANE_ROOT,
    scheduleOrigin = null,
    optsTotal = null,
    onProgress = null,
    abortSignal = null,
  } = {}
) {
  const oracle = new ethers.Contract(computeRootAddress, COMPUTE_ROOT_ABI, provider);
  const t0 = Date.now();
  const isIterator = typeof derivedAddresses[Symbol.asyncIterator] === "function";
  const total = isIterator ? (optsTotal ?? null) : derivedAddresses.length;

  // Collect the addresses: the leaf set is the whole schedule. For a
  // stream, the total is the caller's known count; the bar moves as the
  // derive runs.
  const addresses = [];
  const push = (leaf) => {
    addresses.push(typeof leaf === "string" ? leaf : leaf.address);
    onProgress?.({ done: addresses.length, total: total ?? addresses.length, ms: Date.now() - t0 });
  };
  if (isIterator) {
    for await (const leaf of derivedAddresses) {
      if (abortSignal?.aborted) throw new Error("mine aborted");
      push(leaf);
    }
  } else {
    for (const leaf of derivedAddresses) {
      if (abortSignal?.aborted) throw new Error("mine aborted");
      push(leaf);
    }
  }
  const width = assertWidth(addresses.length);
  const leafHashes = addresses.map((a) => merkleLeafHash(a));
  const root = await oracle.computeRoot(leafHashes, { gasLimit: 29_000_000 });
  onProgress?.({ done: width, total: width, ms: Date.now() - t0 });

  return {
    version: 1,
    lane: laneRoot,
    scheduleOrigin,
    root,
    width,
    addresses: null, // set by the streaming composer (or by callers who have the list)
    paths: null,
    builtAt: new Date().toISOString(),
  };
}

// ============================================================================
// THE FAST PIPELINE — mining → artifact → proof → sign, the whole chain with
// the part roots carried through.
//
// The mine (foldCoordinator, a worker pool) already computes every part's
// root as its answers come in — zero extra hashing. Those roots are what
// makes the proof cheap: the upper path reads them and only the leaf's own
// part is folded (serialProofFast / parallelProofFast). The plain mine
// (buildScheduleArtifact) drives the contract's computeRoot eth_call
// instead and returns no part roots, so its proofs re-fold the whole tree.
//
// A developer who wants the fast chain calls THESE, in order:
//   mineXpubFast          — xpub + width → the fast-proof lean artifact
//   serialSignPersonalFast — the personal signing entry (fast proof default)
//   serialSignTypedDataFast — the EIP-712 signing entry (fast proof default)
// The slow entry points (buildScheduleArtifact, serialSignPersonal,
// serialSignTypedData) are untouched beside them.
// ============================================================================

/// THE FAST GENESIS: xpub + width → the lean artifact carrying the mine's
/// part roots. A worker pool folds the parts (spawn + workerUrl, cap), or —
/// with no spawner — the fold runs in-thread (the nets' shape).
///
/// The artifact is makeLeanArtifactFast's: { …, root, width, partSize,
/// partRoots }. It is the fast-proof artifact: hand it to serialProofFast /
/// parallelProofFast, or to the fast signing entries below.
///
///   opts: { xpub, width, partLeaves = 2048, cap = 8, spawn?, workerUrl?,
///           onSummit?, onProgress? }
export async function mineXpubFast({ xpub, width, scheduleOrigin, validityWindow, partLeaves = 2048, cap = 8, spawn = null, workerUrl = null, onSummit = null, onProgress = null }) {
  if (!xpub || typeof xpub !== "string" || !/^(xpub|tpub)/.test(xpub))
    throw new Error("mineXpubFast: xpub required (base58 'xpub…'/'tpub…' string)");
  if (scheduleOrigin == null || validityWindow == null)
    throw new Error("mineXpubFast: scheduleOrigin and validityWindow required (the block clock names the leaf)");
  const w = assertWidth(width);
  let r;
  if (spawn) {
    r = await foldCoordinator({ spawn, workerUrl, xpub, width: w, partLeaves, cap, onSummit, onProgress, scheduleOrigin, validityWindow });
  } else {
    r = foldCoordinatorInThread({ xpub, width: w, partLeaves, scheduleOrigin, validityWindow });
    onProgress?.({ done: w, total: w });
  }
  return makeLeanArtifactFast({
    stemXpub: xpub, width: r.width, root: r.root, partSize: r.partSize, partRoots: r.partRoots, scheduleOrigin, validityWindow,
  });
}
