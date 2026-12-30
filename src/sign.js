// succession-library-js — the serial message signing pipeline: personal and
// typed-data entry points, the shared height-bound pipeline, the digest and
// window twins, the proof builders, and the ceiling guard.

import { ethers, TypedDataEncoder } from "ethers";
import { MESSAGE_LANE_ROOT } from "./config.js";
import { deriveScheduleAddressesFromMnemonic, windowStartJS } from "./lanes.js";
import { makeProvider } from "./helpers.js";
import { leanLeafAddress, leanLeafHashAt, anchorArtifact } from "./artifact.js";
import { merkle_buildSlice, merkle_buildThinSlice, merkle_pathInSlice, merkle_verifySlicePath } from "./merkle/slice.js";
import { sliceCoversWindow } from "./merkle/cache.js";
import { merkle_leafHash as merkleLeafHash } from "./merkle/tree.js";
import { parallelProof, parallelProofFast } from "./fold-coordinator.js";

// ============================================================================
// serialSignTypedData — the typed-data sibling of serialSignPersonal.
//
// A dapp hands the SAME payload it would send to eth_signTypedData_v4:
// { types, primaryType, domain, message } (the EIP-712 request shape),
// plus the height. The wallet computes the EIP-712 digest with
// TypedDataEncoder.hash and passes THAT bytes32 into the shared serial
// pipeline — which is message-agnostic (typed_data.test.js T1 pins the
// seam) — so the digest the schedule key signs is
//     serialDigest(height, TypedDataEncoder.hash(domain, types, message)).
// Everything after the digest (device, blob, window law) is the existing
// pipeline, untouched: it is the shared serialSignMessageHash internal called
// with the EIP-712 digest as the message (no second hash).
//
// @param pc      { typedData: { types, primaryType, domain, message },
//                  height }   (primaryType is read from types when absent)
// @param cfg, log, DEVICE, artifact, deployHeight, validityWindow
//                exactly as serialSignPersonal (validityWindow is required)
// ============================================================================
export async function serialSignTypedData(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, buildProof = serialProof) {
  if (pc?.height == null) throw ({ code: -32602, message: "missing height param (serial signatures are height-bound)" });
  const td = pc.typedData;
  if (!td || !td.types || !td.domain || td.message == null)
    throw ({ code: -32602, message: "typedData needs { types, domain, message }" });
  // TypedDataEncoder derives the primary type from the types object when
  // primaryType is absent; the dapp may pass eth_signTypedData_v4's shape
  // (which includes primaryType) or a bare literal.
  const typedHash = TypedDataEncoder.hash(td.domain, td.types, td.message);
  log(`typed hash: ${typedHash}`);
  return await serialSignMessageHash(typedHash, pc.height, cfg, log, DEVICE, artifact,
    deployHeight, validityWindow, buildProof);
}

/// The reference proof builder: the sibling path for the leaf at `ordinal`
/// (1-based window index) over the artifact's tree, built in-thread by
/// partialMountain. LEAN artifacts get the lazy leaf-data getter (one
/// derivation per leaf); FAT artifacts map their address list up front
/// (the legacy shape; tests pin it). This is the default `buildProof` of
/// serialSignPersonal, and the drop-in counterpart of parallelProof.
/// The reference proof builder: the sibling path for the leaf at `leafIndex`
/// (0-based) over the artifact's tree, built in-thread by the slice cache.
/// LEAN artifacts get the lazy leaf-hash getter (one derivation per leaf);
/// FAT artifacts map their address list up front (the legacy shape; tests
/// pin it). This is the default `buildProof` of serialSignPersonal, and the
/// drop-in counterpart of parallelProof.
///
/// Returns { leafIndex, siblings } — the flat bottom-up sibling array the
/// contract's MerkleProof.merkle_verify takes, sealed against the artifact's root.
export function serialProof(artifact, leafIndex, { log } = {}) {
  const isLean = artifact?.kind === "lean";
  const width = Number(artifact.width);
  const leafAt = isLean
    ? leanLeafHashAt(artifact)
    : (i) => merkleLeafHash(artifact.addresses[i]);
  // A slice wide enough for the leaf's whole sibling path is the whole width
  // (the widen rule: upper siblings span the tree). partSize = the largest
  // power of two dividing the width, capped at 2048.
  const partSize = Math.min(width, 2048);
  const slice = merkle_buildSlice({ from: 0, to: width - 1, partSize, leafAt, width, root: artifact.root });
  const p = merkle_verifySlicePath(slice, leafIndex, artifact.root);
  log?.(`proof: leaf ${p.leafIndex}, ${p.siblings.length} siblings, sealed against root`);
  return { leafIndex: p.leafIndex, siblings: p.siblings };
}

/// THE FAST PROOF (the thin slice): same inputs, same output as serialProof,
/// but when the artifact carries the mine's part roots (artifact.partRoots)
/// the upper path reads them and only the leaf's own part is folded — the
/// whole tree is NOT re-derived. An artifact without partRoots falls back to
/// serialProof's whole-tree slice.
///
/// The seal is the same: merkle_verifySlicePath climbs to artifact.root.
export function serialProofFast(artifact, leafIndex, { log } = {}) {
  const partRoots = Array.isArray(artifact?.partRoots) ? artifact.partRoots : null;
  if (!partRoots) return serialProof(artifact, leafIndex, { log });
  const isLean = artifact?.kind === "lean";
  const width = Number(artifact.width);
  const leafAt = isLean
    ? leanLeafHashAt(artifact)
    : (i) => merkleLeafHash(artifact.addresses[i]);
  // the artifact's own part granularity (partRoots.length === width/partSize)
  const partSize = artifact.partSize ?? Math.min(width, 2048);
  const slice = merkle_buildThinSlice({
    from: 0, to: width - 1, partSize, leafAt, width, root: artifact.root,
    partRoots, targetLeafIndex: leafIndex,
  });
  const p = merkle_verifySlicePath(slice, leafIndex, artifact.root);
  log?.(`proof (thin): leaf ${p.leafIndex}, ${p.siblings.length} siblings, sealed against root`);
  return { leafIndex: p.leafIndex, siblings: p.siblings };
}

/// Wrap a parallel proof pool as a `buildProof` for serialSignPersonal.
/// Two pool shapes, one builder:
///   { proof }                      — a remote call fn(args) -> proof
///                                   (the offscreen handler, the nets' closure)
///   { spawn, workerUrl, ...opts }  — a local pool (parallelProof's own options:
///                                   subSize?, subsPerMountain?, cap?)
/// The returned (artifact, leafIndex, { emit }) reads the artifact's stem xpub
/// and width, and returns the same proof shape serialProof does (the slice
/// path {leafIndex, siblings}, sealed against artifact.root). Lean artifacts
/// only: parallelProof consumes the stem xpub, which a fat artifact does not
/// carry.
export function makeProofBuilder(pool) {
  if (!pool) throw new Error("makeProofBuilder: pool required ({ proof } | { spawn, workerUrl, ... })");
  if (!pool.proof && !(pool.spawn && pool.workerUrl))
    throw new Error("makeProofBuilder: source 'proof' or { spawn, workerUrl } required");
  return async function buildProof(artifact, leafIndex, { emit, log } = {}) {
    if (artifact?.kind !== "lean") throw new Error("parallelProof needs a lean artifact (stem xpub)");
    const args = {
      xpub: artifact.stemXpub, width: Number(artifact.width), leafIndex,
      scheduleOrigin: artifact.scheduleOrigin, validityWindow: artifact.validityWindow,
      subSize: pool.subSize, subsPerMountain: pool.subsPerMountain, cap: pool.cap,
      onProgress: emit ? (done, total) => emit(done, total) : undefined,
    };
    const proof = pool.proof
      ? await pool.proof(args)
      : await parallelProof({ spawn: pool.spawn, workerUrl: pool.workerUrl, ...args });
    log?.(`proof (parallel): leaf ${proof.leafIndex}, ${proof.siblings.length} siblings`);
    return proof;
  };
}

/// THE FAST PROOF BUILDER — makeProofBuilder's counterpart for the fast
/// path, for callers with a worker pool. The artifact's part roots (the
/// fast-proof artifact: mineXpubFast / makeLeanArtifactFast) let the
/// proof read the upper path and fold only the leaf's part, split k ways
/// (pool.fineSplit, clamped by clampFineSplit). Sealed against the
/// artifact's root. An artifact without partRoots falls back to
/// parallelProof (the whole-tree fan-out).
///
///   pool: { spawn, workerUrl?, cap?, fineSplit?, partLeaves?, onStage? }
export function makeProofBuilderFast(pool) {
  if (!pool || !pool.spawn) throw new Error("makeProofBuilderFast: pool { spawn, … } required");
  return async function buildProofFast(artifact, leafIndex, { emit, log } = {}) {
    if (artifact?.kind !== "lean") throw new Error("parallelProofFast needs a lean artifact (stem xpub)");
    const proof = await parallelProofFast({
      xpub: artifact.stemXpub, width: Number(artifact.width), leafIndex,
      scheduleOrigin: artifact.scheduleOrigin, validityWindow: artifact.validityWindow,
      partLeaves: pool.partLeaves ?? artifact.partSize, partRoots: artifact.partRoots,
      root: artifact.root, fineSplit: pool.fineSplit, cap: pool.cap,
      spawn: pool.spawn, workerUrl: pool.workerUrl,
      onProgress: emit ? (done, total) => emit(done, total) : undefined,
    });
    log?.(`proof (fast): leaf ${proof.leafIndex}, ${proof.siblings.length} siblings`);
    return proof;
  };
}

// THE PIPELINE (internal): everything after the message hash — anchor,
// ceiling, window, key, proof, digest, device, blob — with the message
// digest passed in explicitly. serialSignPersonal (personal lane) and
// serialSignTypedData (EIP-712 lane) each compute their hash and call here.
async function serialSignMessageHash(messageHash, height, cfg, log, DEVICE, artifact, deployHeight,
                                    validityWindow, buildProof = serialProof) {
  const provider = makeProvider(cfg);
  if (!messageHash) throw ({ code: -32602, message: "missing message param" });
  if (height == null) throw ({ code: -32602, message: "missing height param (serial signatures are height-bound)" });

  // THE PROGRESS HOOK (the message-signing window's bar): cfg.onProgress,
  // when given, receives { phase, done?, total? } at each phase of the
  // pipeline. It rides cfg (not the positional args) so every existing
  // caller and net is untouched. Phases, in order:
  //   anchor → ceiling → window → key → proof (done/total per sub-mountain)
  //   → digest → device (the human wait; no honest fraction) → blob
  const progress = typeof cfg?.onProgress === "function" ? cfg.onProgress : () => {};
  const emit = (phase, done, total) => { try { progress({ phase, done, total }); } catch { /* a listener never breaks signing */ } };
  emit("anchor");

  // The artifact may be FAT (addresses[] carried) or LEAN (stemXpub
  // carried; everything derived on demand). Both prove identically; the
  // storage story differs. A lean artifact is also chain-anchored here —
  // its root must equal the live serialRoot — because without a stored
  // list, the chain commitment is the artifact's only integrity witness.
  const isLean = artifact?.kind === "lean";
  if (isLean) {
    if (!artifact?.stemXpub || !artifact?.root) throw ({ code: -32602, message: "lean artifact missing stemXpub/root (cannot prove window membership)" });
    await anchorArtifact(provider, cfg.WALLET, artifact);
    log(`lean artifact anchored: width ${artifact.width}, root matches the live serialRoot ✓`);
  } else if (!artifact?.addresses?.length) {
    throw ({ code: -32602, message: "schedule artifact missing (cannot prove window membership)" });
  }
  if (deployHeight == null) throw ({ code: -32602, message: "deployHeight required (window math is anchored at deployment)" });
  if (validityWindow == null) throw ({ code: -32602, message: "validityWindow required (the wallet's window length in blocks)" });

  const heightBN = BigInt(height);
  const vw = BigInt(validityWindow);
  const bh = BigInt(deployHeight);

  // -- Step 1: ceiling + lower bound (the plugin's own policy gates) -------
  emit("ceiling");
  const verdict = await ceilingCheck(provider, cfg.WALLET, height);
  if (!verdict.ok) {
    const err = new Error(CEILING_REFUSAL +
      ` [requested height ${verdict.height}, current block ${verdict.current}, maxHeightAhead ${verdict.maxAhead}]`);
    err.ceiling = verdict;
    throw err;
  }
  log(`ceiling ok: height ${verdict.height} <= ${verdict.current} + ${verdict.maxAhead}`);
  if (heightBN < bh) throw ({ code: -32602, message: `height ${height} predates the schedule (deployHeight ${bh})` });

  // -- Step 2: the window the height names ----------------------------------
  emit("window");
  const window = windowOfJS(heightBN, bh, vw);
  const effWidth = isLean ? Number(artifact.width) : artifact.addresses.length;
  log(`window: ${window} (of ${effWidth} mined windows)`);
  if (window < 0n || window >= BigInt(effWidth))
    throw ({ code: -32602, message: `window ${window} beyond the mined schedule (${effWidth})` });

  // -- Step 3: the committed key, proven against a fresh derivation ---------
  emit("key");
  // LEAN: the derivation IS the source (the artifact carries the stem xpub;
  // the key agreement check is the SUMMIT check below plus the anchor call
  // above — the derived key must be the leaf the proof commits to).
  // FAT (pre-lean shape): the stored address is compared against the
  // mnemonic's fresh derivation, as before.
  let committedKey;
  if (isLean) {
    committedKey = leanLeafAddress(artifact, Number(window));
    log(`serialKey: ${committedKey} (window ${window}, derived from the artifact's stem xpub)`);
  } else {
    committedKey = artifact.addresses[Number(window)];
    const freshKey = deriveScheduleAddressesFromMnemonic(cfg.MNEMONIC, Number(window) + 1, artifact.lane,
      { scheduleOrigin: deployHeight, validityWindow }).at(-1).address;
    if (committedKey.toLowerCase() !== freshKey.toLowerCase())
      throw new Error(`schedule artifact disagrees with the mnemonic at window ${window}: artifact ${committedKey}, derived ${freshKey} — refusing to sign`);
    log(`serialKey: ${committedKey} (window ${window}, artifact=derivation ✓)`);
  }

  // -- Step 4: the proof (the builder does the math) -----------------------
  // The proof comes from the `buildProof` argument — default serialProof
  // (the in-thread reference), parallelProof wrapped by makeProofBuilder
  // when the caller has a pool. One call, one job; the choice was the
  // caller's, not this function's.
  //
  // the leaf is named by its 0-based leafIndex: window w <-> leafIndex w
  const leafIndex = Number(window);
  emit("proof");
  const proof = await buildProof(artifact, leafIndex, {
    emit: (done, total) => emit("proof", done, total),
    log,
  });

  // -- Step 5: the digest and the device's signature ------------------------
  emit("digest");
  const digest = serialDigestJS(heightBN, messageHash);
  log(`digest: ${digest}`);
  log("THE DEVICE IS NOW ASKING — review and approve on the wallet");
  emit("device");
  const sig = await DEVICE.signSerialDigest(`${MESSAGE_LANE_ROOT}${windowStartJS(bh, vw, window)}`, digest);
  log("device signed ✓");

  // -- Step 6: the blob, ABI-encoded in the contract's struct order ---------
  emit("blob");
  const blob = {
    height,
    serialKey: committedKey,
    signature: sig,
    leafIndex,
    width: isLean ? Number(artifact.width) : artifact.width,
    siblings: proof.siblings,
  };
  const abiEnc = new ethers.AbiCoder();
  const encoded = abiEnc.encode(
    ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]"],
    [blob.height, blob.serialKey, blob.signature, blob.leafIndex, blob.width, blob.siblings]);
  log(`blob assembled: width ${blob.width}, leafIndex ${blob.leafIndex}`);
  return { blob, encoded };
}

/// Serial message signing, personal lane: messageHex (raw text bytes, no 0x
/// prefix) is hashed once — messageHash = keccak256(pc.messageHex) — then
/// the shared pipeline signs serialDigest(height, messageHash) with the
/// window's key.
export async function serialSignPersonal(pc, cfg, log, DEVICE, artifact, deployHeight,
                                        validityWindow, buildProof = serialProof) {
  if (!pc?.messageHex) throw ({ code: -32602, message: "missing message param" });
  const messageHash = ethers.keccak256(ethers.getBytes("0x" + pc.messageHex));
  return await serialSignMessageHash(messageHash, pc.height, cfg, log, DEVICE, artifact,
    deployHeight, validityWindow, buildProof);
}

/// THE FAST PROOF CHOOSER — the buildProof a fast signing entry defaults to:
/// serialProofFast when the artifact carries its part roots (the fast-proof
/// artifact: mineXpubFast / makeLeanArtifactFast), serialProof otherwise
/// (an artifact without part roots still signs — the slow reference path).
export function proofBuilderFast(artifact, leafIndex, opts) {
  return Array.isArray(artifact?.partRoots)
    ? serialProofFast(artifact, leafIndex, opts)
    : serialProof(artifact, leafIndex, opts);
}

/// Serial message signing, personal lane — THE FAST ENTRY: same contract as
/// serialSignPersonal (same args, same blob), but the proof defaults to the
/// fast path (proofBuilderFast: the thin slice when the artifact carries the
/// part roots, serialProof when it does not). A caller with a worker pool
/// passes a buildProof (makeProofBuilder / parallelProofFast wrapped) to
/// take the proof off the calling thread.
export async function serialSignPersonalFast(pc, cfg, log, DEVICE, artifact, deployHeight,
                                            validityWindow, buildProof = proofBuilderFast) {
  if (!pc?.messageHex) throw ({ code: -32602, message: "missing message param" });
  const messageHash = ethers.keccak256(ethers.getBytes("0x" + pc.messageHex));
  return await serialSignMessageHash(messageHash, pc.height, cfg, log, DEVICE, artifact,
    deployHeight, validityWindow, buildProof);
}

/// Serial message signing, typed-data lane — THE FAST ENTRY: same contract
/// as serialSignTypedData, the proof defaults to proofBuilderFast.
export async function serialSignTypedDataFast(pc, cfg, log, DEVICE, artifact, deployHeight,
                                              validityWindow, buildProof = proofBuilderFast) {
  if (pc?.height == null) throw ({ code: -32602, message: "missing height param (serial signatures are height-bound)" });
  const td = pc.typedData;
  if (!td || !td.types || !td.domain || td.message == null)
    throw ({ code: -32602, message: "typedData needs { types, domain, message }" });
  const typedHash = TypedDataEncoder.hash(td.domain, td.types, td.message);
  log(`typed hash: ${typedHash}`);
  return await serialSignMessageHash(typedHash, pc.height, cfg, log, DEVICE, artifact,
    deployHeight, validityWindow, buildProof);
}

/// THE CACHED PROOF — the buildProof that reads the slice cache (the phone
/// tier: src/merkle/cache.js). The slice is the phone's working set of part
/// grids; a window inside its live parts proves with NO derivation and NO
/// folding — the path is array lookups and the seal is one merkle_climb
/// against the artifact's root.
///
/// The slice can only prove leaves in its LIVE parts. When the window is not
/// covered (sliceCoversWindow false — it is a stand-in part, or the slice is
/// stale), the builder falls back to the fast proof (proofBuilderFast) so a
/// sign never fails for want of a cache. The caller rolls or rebuilds its
/// slice to keep the fast case the common case.
///
///   makeCachedProof(slice)  ->  buildProof(artifact, leafIndex)
export function makeCachedProof(slice) {
  return function buildCachedProof(artifact, leafIndex, opts = {}) {
    if (!slice) return proofBuilderFast(artifact, leafIndex, opts);
    if (!sliceCoversWindow(slice, leafIndex)) return proofBuilderFast(artifact, leafIndex, opts);
    const p = merkle_pathInSlice(slice, leafIndex);
    merkle_verifySlicePath(slice, leafIndex, artifact.root); // the seal
    (opts.log || (() => {}))(`proof (cached): leaf ${p.leafIndex}, ${p.siblings.length} siblings, sealed against root`);
    return { leafIndex: p.leafIndex, siblings: p.siblings };
  };
}

/// Serial message signing, personal lane — THE CACHED ENTRY (CRITICAL FOR
/// PHONE CLIENTS): same contract as serialSignPersonal (same args, same
/// blob), but the proof reads the slice cache when it covers the window
/// (makeCachedProof), falling back to the fast proof otherwise. On a phone
/// this is the entry to use: the ~15–25 s sign collapses to the slice
/// build (once per part) and then ~40 ms of lookup + ECDSA per sign.
///
/// A caller with a cache passes it as buildProof = makeCachedProof(slice);
/// the slice may be a live slice or a deserialized one (deserializeSlice).
export async function serialSignPersonalCached(pc, cfg, log, DEVICE, artifact, deployHeight,
                                               validityWindow, slice = null, buildProof = null) {
  if (!pc?.messageHex) throw ({ code: -32602, message: "missing message param" });
  const messageHash = ethers.keccak256(ethers.getBytes("0x" + pc.messageHex));
  return await serialSignMessageHash(messageHash, pc.height, cfg, log, DEVICE, artifact,
    deployHeight, validityWindow, buildProof ?? makeCachedProof(slice));
}

/// Serial message signing, typed-data lane — THE CACHED ENTRY (CRITICAL FOR
/// PHONE CLIENTS): same contract as serialSignTypedData, the proof reads the
/// slice cache when it covers the window, the fast proof otherwise.
export async function serialSignTypedDataCached(pc, cfg, log, DEVICE, artifact, deployHeight,
                                                validityWindow, slice = null, buildProof = null) {
  if (pc?.height == null) throw ({ code: -32602, message: "missing height param (serial signatures are height-bound)" });
  const td = pc.typedData;
  if (!td || !td.types || !td.domain || td.message == null)
    throw ({ code: -32602, message: "typedData needs { types, domain, message }" });
  const typedHash = TypedDataEncoder.hash(td.domain, td.types, td.message);
  log(`typed hash: ${typedHash}`);
  return await serialSignMessageHash(typedHash, pc.height, cfg, log, DEVICE, artifact,
    deployHeight, validityWindow, buildProof ?? makeCachedProof(slice));
}

/// serialDigestJS(height, message) — the height-bound digest a message key
/// signs, byte-identical to SerialSigner.serialDigest (the interop MUST).
///
/// CHOOSING `height` — WHAT AN APP MUST GET RIGHT OR VERIFICATION FAILS:
///   1. THE WINDOW RULE: windowOf(blob.height) == windowOf(block.number).
///   2. THE CEILING RULE: blob.height <= block.number + maxHeightAhead.
///   3. THE LOWER BOUND: height >= deployHeight (windowOf subtracts in uint64
///      on-chain: a smaller height REVERTS; windowOfJS truncates negatives
///      toward zero and will not catch it for you).
///   4. TYPES ARE PART OF THE DIGEST: height non-negative uint64; message
///      exactly bytes32.
///   5. THE KEY MUST BE A MEMBER OF THE SCHEDULE TREE.
///   6. TIME IS OF THE ESSENCE, TWICE: a blob is verifiable while its window
///      is current and while the named height sits within the ceiling.
export function serialDigestJS(height, message) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ["string", "uint64", "bytes32"], ["SerialSigner", height, message]));
}

/// Schedule window for a height: uint64 truncation = BigInt division.
export function windowOfJS(height, deployHeight, validityWindow) {
  return (BigInt(height) - BigInt(deployHeight)) / BigInt(validityWindow);
}

/// The user's policy message, verbatim.
export const CEILING_REFUSAL =
  "the application requested a signed message with a longer life than " +
  "your security policy allows. you can change maxHeightAhead if you " +
  "disagree with this policy.";

/// Live ceiling check: { ok, height, current, maxAhead } — numbers, not
/// prose; the caller renders the policy (same shape as underfundCheck).
export async function ceilingCheck(provider, wallet, height) {
  const iface = new ethers.Interface([
    "function maxHeightAhead() view returns (uint64)",
  ]);
  const [currentBn, maxAheadRaw] = await Promise.all([
    provider.getBlockNumber(),
    provider.call({ to: wallet, data: iface.encodeFunctionData("maxHeightAhead", []) }),
  ]);
  const current = Number(currentBn);
  const maxAhead = Number(maxAheadRaw);
  const h = Number(height);
  // Strictly greater refuses; equality admits (the contract admits
  // height == now + maxAhead — mirrored, not re-decided).
  return { ok: h <= current + maxAhead, height: h, current, maxAhead };
}
