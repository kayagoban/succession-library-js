// REFERENCE COPY — the MMR-shaped implementation as it stood before the
// vanilla migration (git 5647f42). Not imported by the library and not
// reachable from the barrel. Kept beside the vanilla code so the two can be
// read together while the vanilla sign path is being finished.
//
// The imports below point at the pre-migration module paths; they will not
// resolve as-is (mmr-js is not a dependency of this branch).
//
// fold-range.js — THE WORKER'S ENGINE (§5.1.1, the memory law made code).
// Folds ONE PART of the global schedule — [startIdx, endIdx), a leaf range
// that is a single perfect mountain (a power of two from `decompose`) —
// by deriving its own leaves (derivation-in-worker: no leaf array ever
// crosses a message boundary) and folding in SUB-CHUNKS (default 1,024
// leaves; the memory bound), merging sub-mountains pairwise LOCALLY.
//
// Correctness rests on the lemma family the nets proved (mmr-js
// test/lemma.test.js):
//   - chunk fold = local + shift (T1-T3a): a block folded standalone with
//     shift getSize(global prefix) reproduces the global tree's nodes
//     node-for-node — leaves AND branches;
//   - sub-chunk composition (T2/T4/T6): power-of-two sub-mountains merged
//     in leaf order compose bit-for-bit to the containing mountain;
//   - the alignment law (T3b): part boundaries come from the TOTAL width's
//     binary expansion — the caller's duty, enforced in fold-coordinator.
//
// Pure function: no RPC, no storage, no timers, no message glue — the
// browser worker and the Node nets each bring their own adapter.
import { HDNodeWallet } from "ethers";
import {
  buildChunk, mergeState, getSize, peakBagging, decompose,
  heightAt, getChildren, getLeafIndex,
} from "mmr-js";
import { stitchSiblings } from "./fold-coordinator.js";

// THE ADDRESS RECIPE (G1's law): leaf data = keccak256(abi.encode(address)).
import { keccak256 as _k, AbiCoder as _A } from "ethers";
const _recipe = (addr) => _k(_A.defaultAbiCoder().encode(["address"], [addr]));

/**
 * Fold [startIdx, endIdx) of the xpub's message-lane schedule into its
 * mountain summit, deriving locally, sub-chunk by sub-chunk.
 *
 * @param {object} o
 * @param {string} o.xpub     — the LANE STEM xpub (xpubForLane's output)
 * @param {number} o.startIdx — first leaf ordinal (0-based)
 * @param {number} o.endIdx   — one past the last leaf ordinal
 * @param {number} [o.subSize=1024] — sub-chunk size (power of two; the
 *        memory bound — node arrays live only one sub-chunk at a time)
 * @returns {{root:string, width:number, peaks:string[], summitHash:string}}
 *   `root` is the RANGE-LOCAL bagged root (net-diagnostics only);
 *   `summitHash` is the part's single mountain summit — the ONE value the
 *   coordinator merges (a power-of-two part has exactly one peak).
 */
export async function foldRange({ xpub, startIdx, endIdx, subSize = 1024, targetOrdinal = null, onProgress = null }) {
  if (typeof xpub !== "string" || !/^(xpub|tpub)/.test(xpub))
    throw new Error("foldRange: xpub required (base58 'xpub…'/'tpub…' string)");
  const count = Number(endIdx) - Number(startIdx);
  if (!Number.isFinite(count) || count <= 0)
    throw new Error(`foldRange: empty range [${startIdx},${endIdx})`);
  if ((subSize & (subSize - 1)) !== 0 || subSize < 1)
    throw new Error(`foldRange: subSize ${subSize} must be a power of two`);

  // THE YIELD (first rig lesson, Dec 23): a long fold must breathe or the
  // browser starves the worker's message pump and the coordinator's
  // timeout view freezes. Between sub-chunks, yield to the event loop —
  // a macrotask break lets onmessage handlers run, keeps the tab's UI
  // responsive, and costs nothing measurable (a queued microtask pass
  // per 1,024-leaf block). The mine is CPU-bound but not exclusive.
  const yieldToLoop = () => new Promise((r) => setTimeout(r, 0));

  // THE PARENT IS THE XPUB (§V lane shape): deriveChild(0) hoisted once,
  // then non-hardened child i per leaf — never the caller.
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const parent = stem.deriveChild(0);

  // THE SUB-CHUNK PLAN: the range's own binary decomposition, with any
  // part larger than subSize split into equal subSize pieces (part and
  // subSize are both powers of two, so pieces are perfect mountains).
  const pieces = [];
  for (const part of decompose(count)) {
    if (part <= subSize) pieces.push(part);
    else for (let p = 0; p < part; p += subSize) pieces.push(subSize);
  }

  // FOLD IN LEAF ORDER (append semantics): pieces ascend by offset.
  let w = 0, peaks = [], localOff = 0;
  // THE PROOF PYRAMID'S TARGET (P3): when the caller names a local ordinal
  // (1-based within this range), the worker also carries the leaf's LOCAL
  // SIBLING PATH — hashes computed at GLOBAL positions (buildChunk's
  // shift), bottom-up to this range's summit. The coordinator stitches
  // that path with the other sub-summits (stitchSiblings). No leaf array
  // crosses the message boundary; one extra array of hashes does.
  const wantPath = targetOrdinal != null;
  let targetPiece = null;      // { hashes, piece, localOrdinal, globalStart, index }
  const pieceSummits = [];     // { pos, hash } — every piece summit, for the stitch
  let pieceIndex = 0;
  // THE PROGRESS LAW (, Dec 24): the loop that assembles the work
  // reports as it works — every piece (a sub-chunk of subSize leaves) tells
  // the caller how many leaves are done against the range's total. No hook,
  // no call: the pure fold stays pure (the adapter brings its own channel).
  const totalLeaves = count;
  let leavesDone = 0;
  for (const piece of pieces) {
    if (w > 0) await yieldToLoop(); // breathe between sub-chunks (the yield law)
    const globalStart = Number(startIdx) + localOff;
    const leaves = new Array(piece);
    for (let j = 0; j < piece; j++) {
      leaves[j] = _recipe(parent.deriveChild(globalStart + j).address);
    }
    // THE SHIFT: this piece's mountain lives at global leaf offset
    // globalStart — every node it builds must carry getSize(globalStart).
    const shift = getSize(BigInt(globalStart));
    const c = buildChunk(leaves, shift);
    pieceSummits.push({ pos: shift + BigInt(2 * piece - 1), hash: c.peaks[0] });
    if (wantPath && targetOrdinal > localOff && targetOrdinal <= localOff + piece) {
      targetPiece = { hashes: c.hashes, piece, localOrdinal: targetOrdinal - localOff, globalStart, index: pieceIndex };
    }
    pieceIndex++;
    if (w === 0) { w = piece; peaks = c.peaks; }
    else {
      // THE BASE SHIFT (the foldRange net's discovery): internal merges
      // happen in a chain whose virtual leaf 1 sits at the PART's first
      // leaf — its position lift is getSize(startIdx), CONSTANT for the
      // whole part. The sub-chunk's own build shift varies per piece;
      // the MERGE cursor's shift is the part base only.
      const m = mergeState(w, peaks, c.peaks[0], piece, getSize(BigInt(Number(startIdx))));
      w = Number(m.newWidth); peaks = m.newPeaks;
    }
    localOff += piece;
    leavesDone += piece;
    if (onProgress) onProgress(leavesDone, totalLeaves);
  }
  if (peaks.length !== 1)
    throw new Error(`foldRange: range [${startIdx},${endIdx}) is not a single mountain (${peaks.length} peaks)`);

  // THE LOCAL PATH (only when the caller named a target): walk the piece's
  // shifted hashes from the leaf to the piece summit, then stitch the
  // piece summits up to this range's summit (one level of the same T5 law
  // the coordinator uses). Local geometry: positions 1.. getSize(piece).
  let localPath = null;
  if (wantPath) {
    if (!targetPiece) throw new Error(`foldRange: targetOrdinal ${targetOrdinal} outside [${startIdx},${endIdx})`);
    const { hashes, piece, localOrdinal } = targetPiece;
    const pieceH = Math.log2(piece) + 1;
    const piecePath = [];
    let cursor = getLeafIndex(BigInt(localOrdinal));
    for (let h = 1; h < pieceH; h++) {
      // THE PARENT LAW (mmr-js 0ceafd1): O(1) per level — a node at cursor c
      // is either the LEFT child (parent = c + 2^h) or the RIGHT child
      // (parent = c + 1). No heightAt scan: the left possibility is the one
      // whose height IS h+1.
      const maybeLeft = cursor + (1n << BigInt(h));
      const parentPos = heightAt(maybeLeft) === h + 1 ? maybeLeft : cursor + 1n;
      const [l, r] = getChildren(parentPos);
      piecePath.push(hashes.get(cursor === l ? r : l));
      cursor = parentPos;
    }
    if (piecePath.some((h) => h == null)) throw new Error("foldRange: local path crossed an unfilled node");
    if (pieces.length === 1) localPath = piecePath;
    else {
      // stitch the piece summits inside this range (all pieces aligned)
      const rangeSummitPos = getSize(BigInt(Number(startIdx))) + BigInt(2 * count - 1);
      localPath = stitchSiblings({
        localPath: piecePath,
        subSummitPos: pieceSummits[targetPiece.index].pos,
        subs: pieceSummits,
        summitPos: rangeSummitPos,
      });
    }
  }

  return {
    root: peakBagging(BigInt(w), peaks), width: w, peaks, summitHash: peaks[0],
    ...(localPath ? { localPath } : {}),
  };
}
