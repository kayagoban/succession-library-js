// REFERENCE COPY — the MMR-shaped implementation as it stood before the
// vanilla migration (git 5647f42). Not imported by the library and not
// reachable from the barrel. Kept beside the vanilla code so the two can be
// read together while the vanilla sign path is being finished.
//
// The imports below point at the pre-migration module paths; they will not
// resolve as-is (mmr-js is not a dependency of this branch).
//
// fold-coordinator.js — THE PYRAMID'S MANAGER. Spawns a capped pool of
// chunk-workers, dispatches the width's binary decomposition per the
// alignment law, collects summits by id, merges the chain with mergeState.
// Runtime-neutral BY CONSTRUCTION: the spawner is injected, so the same
// module drives Node worker_threads (nets) and browser Workers (plugin).
// No chrome.*, no DOM, no timers — the caller's event loop feeds it.
//
// THE DERIVATION CONTRACT (§5.1.1, "make it so"): the coordinator ships
// DERIVATION WORK, not derived leaves —
//
//   {id, xpub, startIdx, endIdx, subSize} in; {id, ok, summitHash, width}
//   out; errors arrive as {ok:false, error}.
//
// No leaf array ever crosses a message boundary; each worker derives its
// own range locally (fold-range.js), folds in sub-chunks of subSize (the
// memory law: ~50 MB per worker, not ~600 MB), and answers with 32 bytes.
// The coordinator's merge chain needs the workers' summits only.
//
// Returns { root, width, peaks } — the same triple buildScheduleArtifact's
// oracle produces, proven equal by test/pyramid.test.js.
import { decompose, mergeState, peakBagging, heightAt, getChildren, hashBranch, climbUpFromLeaf, getPeakIndexes, getLeafIndex, getSize } from "mmr-js";
import { HDNodeWallet, keccak256, AbiCoder } from "ethers";

/**
 * NODE SPAWN ADAPTER — wraps a worker_threads Worker in the browser-shaped
 * handle ({postMessage, onmessage, onerror, terminate}) the coordinator
 * consumes. The FIRST bug the coordinator net caught: assigning `.onmessage`
 * on a raw worker_threads Worker sets a property nothing fires (it is an
 * EventEmitter, not a MessagePort). Keep this adapter for every Node net.
 */
export function nodeWorkerSpawner(url) {
  return async () => {
    // LAZY node:worker_threads import — the browser esbuild bundle must
    // never see a Node builtin at top level (it cannot resolve them; the
    // first build attempt died exactly here). This export is nets-only
    // (Node test files); production imports foldCoordinator, not this.
    const nodeWorkers = "node:" + "worker_threads";
    const { Worker } = await import(/* @vite-ignore */ nodeWorkers);
    const w = new Worker(url);
    let onmsg = null, onerr = null;
    w.on("message", (data) => { if (onmsg) onmsg({ data }); });
    w.on("error", (e) => { if (onerr) onerr(e); });
    return {
      postMessage: (m) => w.postMessage(m),
      set onmessage(f) { onmsg = f; },
      set onerror(f) { onerr = f; },
      terminate: () => w.terminate(),
    };
  };
}

/**
 * @param {object} opts
 * @param {(url:string)=>PromiseLike<any>} opts.spawn — (chunk-worker URL/module)
 *   returns a worker handle: { postMessage(msg), onmessage setter,
 *   onerror setter, terminate() }. One job per worker, then terminate —
 *   the W5 shape (spawn cost is ~5-15ms, irrelevant at 11 parts).
 * @param {string[]} leafData — the leaf data-hashes, IN ORDINAL ORDER.
 * @param {number} width — total leaf count (must equal leafData.length).
 * @param {number} [cap=8] — max concurrent workers (the plan's ship cap).
 * @param {string} [workerUrl] — passed to spawn() as the worker location.
 * @returns {Promise<{root:string,width:number,peaks:string[]}>}
 */
export async function foldCoordinator(opts) {
  const { spawn, workerUrl, xpub, subSize = 1024, onSummit = null } = opts;
  // THE PARALLEL SLICE (first rig lesson, Dec 23): opts.partLeaves, when
  // set, REPLACES the binary-expansion parts list with uniform aligned
  // slices — ceil(width / partLeaves) parts of partLeaves leaves each
  // (tail part = the width % partLeaves remainder, which must itself be
  // padded to the alignment law: a non-power-of-two tail breaks T3b, so
  // the caller slices only power-of-two multiples; we enforce loudly).
  // Alignment law satisfied: each part is a power-of-two leaf block on
  // the total's grid; every merge rides the SAME law as before. Binary-
  // expansion dispatch remains the default (the proven path).
  const width = Number(opts.width);
  const cap = Math.max(1, Math.min(opts.cap ?? 8, width));
  if (!Number.isFinite(width) || width < 1) throw new Error("foldCoordinator: width must be >= 1");
  if (!xpub || typeof xpub !== "string" || !/^(xpub|tpub)/.test(xpub))
    throw new Error("foldCoordinator: xpub required (base58 'xpub…'/'tpub…' string)");
  if ((subSize & (subSize - 1)) !== 0 || subSize < 1)
    throw new Error(`foldCoordinator: subSize ${subSize} must be a power of two`);

  // THE ALIGNMENT LAW AT DISPATCH: parts are the total width's binary
  // expansion (largest first) — OR, when partLeaves is set, uniform
  // aligned slices (see the head comment). Each job carries its LEAF
  // RANGE — the worker computes its own shifts from them (the base-shift
  // law lives inside foldRange now, not here).
  const parts = opts.partLeaves
    ? sliceUniform(width, opts.partLeaves)
    : decompose(width);
  const jobs = [];
  let off = 0;
  for (const part of parts) {
    jobs.push({ id: jobs.length, part, off });
    off += part;
  }

  // runSpawn: one worker per job (simplest true thing), concurrency-capped
  // by walking the job list in CAP-sized waves.
  const results = new Array(jobs.length);
  let next = 0;
  const runWave = async () => {
    const wave = [];
    while (wave.length < cap && next < jobs.length) {
      const job = jobs[next++];
      wave.push((async () => {
        const w = await spawn(workerUrl);
        const answer = await new Promise((resolve, reject) => {
          // the worker now posts progress ticks as it folds (the progress
          // law, Dec 24); the ANSWER is the message that isn't one — the
          // first tick resolved as the answer once and the mine died with
          // "chunk 1 failed: undefined" (the mine's own bug, Dec 24).
          // The ticks are dropped here: the mine's bridge counts whole
          // parts (onSummit(job.part)) and would double-count partials.
          w.onmessage = (ev) => {
            const d = ev.data;
            if (d && d.progress) return;
            resolve(d);
          };
          w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
          w.postMessage({ id: job.id, xpub, startIdx: job.off, endIdx: job.off + job.part, subSize });
        });
        w.terminate?.();
        if (!answer.ok) throw new Error(`chunk ${job.id} failed: ${answer.error}`);
        results[job.id] = answer;
        onSummit?.(job.part); // the bridge sums LEAVES, not chunk-counts
      })());
    }
    await Promise.all(wave);
  };

  while (next < jobs.length) await runWave();
  if (results.some((r) => !r)) throw new Error("foldCoordinator: a chunk never answered");

  // THE MERGE CHAIN (ascending leaf order — uniform slices are
  // leaf-ordered; binary-expansion dispatch merges largest-first, and the
  // net-oracle for that shape is pyramidFold. Both orders compose to the
  // same root: the chain is append-semantics over sorted leaf ranges.
  let w = 0, peaks = [];
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k], r = results[k];
    // A part IS a single mountain (foldRange refuses otherwise): its peak
    // list is exactly its summit. The 32-byte answer is the whole truth —
    // the derivation contract ships no peak arrays across the wire.
    if (w === 0) { w = part; peaks = [r.summitHash]; }
    else {
      const m = mergeState(w, peaks, r.summitHash, part);
      w = Number(m.newWidth); peaks = m.newPeaks;
    }
  }
  // THE SUB-SUMMITS (Dec 24, the sub-summit storage): the mine already
  // receives every part's summitHash — collect them (offset + leaf count
  // + hash) so the sign path can READ the sibling sub-summits instead of
  // re-folding them. Zero extra hashing: these are the answers we already
  // had in hand.
  const subSummits = results.map((r, i) => ({ off: jobs[i].off, part: jobs[i].part, hash: r.summitHash }));
  return { root: peakBagging(BigInt(w), peaks), width: w, peaks, subSummits };
}

/**
 * Uniform aligned slice for the parallel mine. partLeaves MUST be a power
 * of two; the width MUST be a power-of-two multiple of partLeaves (the
 * rehearsal shapes satisfy both: 2^21 = 1024 x 2^11). Any other shape is
 * refused loudly — T3b's law is not negotiable at dispatch.
 */
function sliceUniform(width, partLeaves) {
  if ((partLeaves & (partLeaves - 1)) !== 0 || partLeaves < 1)
    throw new Error(`sliceUniform: partLeaves ${partLeaves} must be a power of two`);
  if (width % partLeaves !== 0)
    throw new Error(`sliceUniform: width ${width} is not a multiple of partLeaves ${partLeaves}`);
  const n = width / partLeaves;
  return Array.from({ length: n }, () => partLeaves);
}

// ============================================================================
// THE PROOF PYRAMID — the read-path stitcher (T5's law as code)
// ============================================================================
//
// THE PROBLEM: partialMountain (succession_library, Section VI) rebuilds a
// whole mountain to prove one leaf — O(mountain). At 2^17 the first mountain
// is 65,536 leaves ≈ 39 s against a 48 s validity window. The fix is the
// same lemma the mine pyramid proved on the write path, used on the read
// path: the mountain's leaves are split into aligned sub-mountains; each
// sub-mountain is folded by a worker (the derivation contract — derivation,
// not leaves); the coordinator gets every sub-summit plus ONE worker's
// local path, and stitches the global sibling array.
//
// THE LEMMA (T5, mmr-js test/lemma.test.js): the global sibling path of a
// leaf is — its local path inside its sub-mountain (shift-imaged to global
// positions) FOLLOWED BY, one per merge level, the neighbour's summit
// (the other child of the parent at that level). Above the mountain, the
// other peaks ride the blob's `peaks` array, never `siblings`.
//
// WHAT THIS FUNCTION TAKES (everything the coordinator holds after the
// workers answer — no leaf data, no derivation):
//   localPath        the target sub-mountain's bottom-up sibling hashes
//                    (partialMountain on the SUB-mountain; positions local
//                    to it; hashes already global — the worker folds with
//                    the base shift, so the hashes ARE the global hashes)
//   subSummitPos     the target sub-mountain's summit, GLOBAL node position
//   subs             [{pos, hash}] — the summit of EVERY sub-mountain of
//                    the containing mountain (global positions, global
//                    hashes; the target's own included)
//   summitPos        the containing mountain's summit, GLOBAL node position
//
// WHAT IT RETURNS: the global `siblings` array in Solidity order (index i =
// sibling at height i+1 going up) — exactly what partialMountain returns.
//
// HOW: (a) build the assembly map of the sub-summits upward — the same
// fold partialMountain runs, but seeded by the sub-summits instead of the
// leaves; (b) walk from the sub-summit to the mountain summit, at each
// level the sibling is the other child (getChildren) looked up in the
// assembly map; (c) prepend the local path.
export function stitchSiblings({ localPath, subSummitPos, subs, summitPos, baseLeaf = null }) {
  subSummitPos = B(subSummitPos);
  summitPos = B(summitPos);
  const subH = heightAt(subSummitPos);
  const topH = heightAt(summitPos);
  if (subH > topH) throw new Error(`stitchSiblings: sub-summit ${subSummitPos} above summit ${summitPos}`);
  if (!Array.isArray(localPath) || localPath.length !== subH - 1)
    throw new Error(`stitchSiblings: localPath length ${localPath?.length} != sub-height-1 ${subH - 1}`);

  // (a) the assembly map: seed with the sub-summits (height subH), fold up
  //     the mountain's node range. Positions are GLOBAL; keys are global;
  //     the fold's hashBranch uses the node's own position — identical to
  //     the global tree's own algebra.
  //
  //     THE ENUMERATION LAW (Dec 24, the fine-granularity cost): the old
  //     loop scanned EVERY position up to the summit once per level
  //     (heightAt is a BigInt while-loop: 2M calls = 10.4 s) — at a 2^20
  //     mountain that is ~19M calls (~100 s) and it made the stored-entry
  //     layout (9 levels) SLOWER than the 8-sub one (3 levels). But the
  //     nodes at height h are arithmetic: a height-h node at leaf offset
  //     off, ALIGNED to 2^(h-1), sits at getSize(off) + 2^h - 1 (verified
  //     against heightAt on the aligned range 8194/8194). ALIGNMENT IS
  //     LOAD-BEARING: an offset not divisible by 2^(h-1) yields a node of
  //     some other height (probe: base 8, h 5 → height 4). The walk below
  //     only ever asks for aligned offsets (mBase is a mountain base, off
  //     steps by sLeaves); a caller passing an unaligned baseLeaf would
  //     silently build wrong nodes. So each level is
  //     a short walk over its own nodes (a level of a 2^20 mountain has at
  //     most 2^19 leaves → the sum over heights is ~span, not span x levels).
  //     baseLeaf is the mountain's first leaf offset (parallelProof's
  //     leavesBefore); the mountain's leaves are [baseLeaf, baseLeaf+span).
  const node = new Map();
  for (const s of subs) node.set(B(s.pos), s.hash);
  const spanLeaves = 1 << (topH - 1);
  // the mountain's first leaf offset: derived from the summit itself
  // (summit = getSize(base) + 2^topH - 1; getSize is monotone → binary
  // search, ~20 steps at 2^20) so a caller need not know it. baseLeaf, when
  // given (parallelProof passes its own leavesBefore), saves the search.
  let mBase = baseLeaf;
  if (mBase == null) {
    let lo = 0n, hi = 1n << 40n;
    while (lo < hi) {
      const mid = (lo + hi + 1n) >> 1n;
      const pos = getSize(mid) + BigInt(2 ** topH - 1);
      if (pos <= summitPos) lo = mid; else hi = mid - 1n;
    }
    mBase = Number(lo);
  }
  for (let h = subH + 1; h <= topH; h++) {
    const sLeaves = 1 << (h - 1);
    for (let off = mBase; off < mBase + spanLeaves; off += sLeaves) {
      const pos = getSize(BigInt(off)) + BigInt(2 * sLeaves - 1);
      const left = pos - BigInt(1 << (h - 1));
      const right = pos - 1n;
      if (node.has(left) && node.has(right))
        node.set(pos, hashBranch(pos, node.get(left), node.get(right)));
    }
  }

  // (b) walk from the sub-summit up to the summit: at each level the
  //     sibling is the other child of the parent.
  const topSiblings = [];
  let cursor = subSummitPos;
  for (let h = subH + 1; h <= topH; h++) {
    // the parent: cursor is either the left child (parent = cursor + 2^(h-1))
    // or the right child (parent = cursor + 1). No heightAt scan: the left
    // possibility is the one whose height IS h.
    const maybeLeft = cursor + (1n << BigInt(h - 1));
    const parent = Number(heightAt(maybeLeft)) === h ? maybeLeft : cursor + 1n;
    const [l, r] = getChildren(parent);
    const sib = cursor === l ? r : l;
    if (!node.has(sib)) throw new Error(`stitchSiblings: sibling ${sib} (height ${h}) not in the assembly`);
    topSiblings.push(node.get(sib));
    cursor = parent;
  }
  if (cursor !== summitPos) throw new Error(`stitchSiblings: climb ended at ${cursor}, not summit ${summitPos}`);

  // (c) the global array is local path (bottom-up) then the merge levels
  return [...localPath, ...topSiblings];
}

// ============================================================================
// THE SEAL (P2) — the parallel path's counterpart of partialMountain's
// own summit check. partialMountain folds the mountain and throws if the
// recomputed summit != stored peak; the parallel path never folds the
// mountain, so its seal is the CLIMB: the leaf, up the stitched siblings,
// must land on the stored peak (the blob's `peaks[summitIdx]`, which the
// contract checks against the metadata to the live serialRoot).
//
// Corrupt a peak, or a sub-summit the stitch was built from, and the
// climb lands somewhere else — the verification refuses, loudly, with the
// same shape of message the serial path prints.
export function verifyStitched({ leafOrdinal, leafDataHash, siblings, peak }) {
  const climbed = climbUpFromLeaf(leafOrdinal, leafDataHash, siblings);
  const stored = String(peak).toLowerCase();
  const got = String(climbed.node).toLowerCase();
  if (got !== stored) {
    throw new Error(`recomputed summit ${climbed.node} != stored peak ${peak} (parallel proof, leaf ${leafOrdinal}, landed at node ${climbed.cursorIndex})`);
  }
  return climbed;
}

// ============================================================================
// THE PROOF PYRAMID — the orchestrator (P3)
// ============================================================================
//
// parallelProof — the drop-in replacement for partialMountain on the sign
// path. Same inputs the artifact gives (xpub, width, ordinal, peaks), same
// output shape ({leafPosition, summitPosition, summitHash, siblings}).
//
// The mountain covering `ordinal` is split into k aligned sub-mountains
// (default k = 8, capped at the mountain's own leaf count). Each sub is a
// job on the derivation contract — {xpub, startIdx, endIdx, subSize};
// the sub that carries the target also carries targetOrdinal (1-based,
// local to the sub) and answers with its local sibling path as well.
// The coordinator stitches (T5) and seals (the climb must land on the
// stored peak), then returns exactly what partialMountain returns.
// clampFineSplit: the requested worker count clamped to what an entry's
// geometry allows — a power of two dividing the span, slice >= 2 leaves.
// Exported so the parallel-proof net pins the clamp directly.
export function clampFineSplit(want, span) {
  let n = Math.max(1, Math.floor(Number(want) || 1));
  // power of two at or below the request (builtin clz32: no overflow path)
  if ((n & (n - 1)) !== 0) n = n < 2 ? 1 : 1 << (31 - Math.clz32(n));
  while (n > 1 && (span % n !== 0 || ((span / n) & ((span / n) - 1)) !== 0 || span / n < 2)) n >>= 1;
  return n;
}

export async function parallelProof({
  spawn, workerUrl, xpub, width, ordinal, peaks,
  subSize = 1024, subsPerMountain = 8, cap = 8, onSummit = null, onProgress = null,
  subSummits = null, onStage = null, fineSplit = 1,
}) {
  // THE STAGE LAW (, Dec 25): the proof's only real stall is its
  // own — the bar belongs to the proof alone (the other pipeline stages are
  // milliseconds). Inside the proof, leaf ticks are too few to move the bar
  // (one 2,048-leaf entry folds in two subSize=1024 pieces) while ~20 s pass
  // in the stored-entry sweep and the stitch. So the coordinator announces
  // WHICH PART of the proof it is in (a stage name — no fake percentage):
  // onStage(name) at each boundary. The popup's label shows the name.
  const stage = (name) => { try { onStage?.(name); } catch { /* a listener never breaks a proof */ } };
  width = Number(width);
  ordinal = Number(ordinal);
  if (!Number.isFinite(width) || width < 1) throw new Error("parallelProof: width must be >= 1");
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > width)
    throw new Error(`parallelProof: ordinal ${ordinal} outside schedule (${width})`);
  if (!xpub || typeof xpub !== "string" || !/^(xpub|tpub)/.test(xpub))
    throw new Error("parallelProof: xpub required (base58 'xpub…'/'tpub…' string)");
  if ((subSize & (subSize - 1)) !== 0 || subSize < 1)
    throw new Error(`parallelProof: subSize ${subSize} must be a power of two`);

  // (1) locate the containing mountain — the same walk partialMountain
  //     runs: peak indexes, the peak whose leaf span covers the ordinal.
  stage("locating the mountain…");
  const peakIdx = getPeakIndexes(width);
  let summitIdx = -1, leavesBefore = 0;
  for (let i = 0; i < peakIdx.length; i++) {
    const h = heightAt(peakIdx[i]);
    const spanLeaves = 1 << (h - 1);
    if (leavesBefore + spanLeaves >= ordinal) { summitIdx = i; break; }
    leavesBefore += spanLeaves;
  }
  if (summitIdx < 0) throw new Error("parallelProof: no peak covers the ordinal");
  const summitPos = peakIdx[summitIdx];
  const summitH = heightAt(summitPos);
  const span = 1 << (summitH - 1);

  // (2) the sub-decomposition: k aligned sub-mountains, k a power of two.
  //     THE FINEST STORED GRANULARITY (option 1, , Dec 24): when
  //     the artifact's subSummits tile the mountain at their own part size
  //     (the mine stores parts every 2,048 leaves), use THAT as the sub
  //     span instead of subsPerMountain — the mountain becomes 512 entries,
  //     511 of them answers from storage, and only the one entry that
  //     contains the leaf folds. The 8-sub layout folded the target's
  //     131,072 leaves (~100 s); the 2,048-leaf entry folds in ~1.5 s.
  //     The seal still lands on the stored peak (verifyStitched), so a
  //     wrong stored hash fails loudly just as before.
  let k = Math.min(subsPerMountain, span);
  if ((k & (k - 1)) !== 0) throw new Error(`parallelProof: subsPerMountain ${subsPerMountain} must be a power of two`);
  let subSpan = span / k;
  if (Array.isArray(subSummits) && subSummits.length > 0) {
    const entry = Number(subSummits[0]?.part);
    if (Number.isFinite(entry) && entry > 0 && (entry & (entry - 1)) === 0 &&
        span % entry === 0 && entry < subSpan) {
      const fineK = span / entry;
      if ((fineK & (fineK - 1)) === 0) { k = fineK; subSpan = entry; }
    }
  }
  const subPositions = [];
  for (let i = 0; i < k; i++) {
    const subOff = leavesBefore + i * subSpan;
    subPositions.push(getSize(BigInt(subOff)) + BigInt(2 * subSpan - 1));
  }
  const targetSub = Math.floor((ordinal - 1 - leavesBefore) / subSpan);
  const targetLocalOrdinal = ordinal - (leavesBefore + targetSub * subSpan);

  // THE STORED SUB-SUMMITS (Dec 24): if the artifact carries the mine's
  // per-part summits, a sub whose range is covered by stored entries is
  // merged from them (a rollup of reads, no folding). The mine stores
  // parts at its own granularity (MINE_PART_LEAVES = 2048), the proof
  // asks for subSpan-sized subs (e.g. 65,536) — so a sub = a run of
  // stored entries merged with the same mergeState the mine itself used.
  // A stored entry's coverage is checked; a gap means that sub folds.
  // Trust: the seal (verifyStitched) lands on the stored peak — a wrong
  // stored hash fails the seal loudly.
  const storedFor = (i) => {
    if (!Array.isArray(subSummits) || subSummits.length === 0) return null;
    const needOff = leavesBefore + i * subSpan;
    const needEnd = needOff + subSpan;
    // collect the stored entries inside this sub (they must tile it)
    const inside = subSummits.filter((s) => s.off >= needOff && s.off < needEnd);
    if (inside.length === 0) return null;
    inside.sort((a, b) => a.off - b.off);
    let cursor = needOff, w = 0, peaks = null;
    for (const s of inside) {
      if (s.off !== cursor) return null; // a gap — the sub must fold
      // merge this piece's summit into the sub's state, base-shifted like
      // the mine's own chain (the sub's first leaf sits at needOff)
      const baseShift = getSize(BigInt(needOff));
      if (w === 0) { w = s.part; peaks = [s.hash]; }
      else {
        const m = mergeState(w, peaks, s.hash, s.part, baseShift);
        w = Number(m.newWidth); peaks = m.newPeaks;
      }
      cursor += s.part;
    }
    if (cursor !== needEnd) return null; // doesn't exactly tile — fold
    if (peaks.length !== 1) return null; // not a single-mountain sub
    return peaks[0];
  };
  const skip = new Array(k).fill(false);
  // THE SWEEP (the ~20 s part of a 23 s proof): 511 subs checked against the
  // stored entries. Announce it, and tick a stage name as it goes (the popup
  // shows the stage; no percentage — the work is a read, not a fold).
  stage("sweeping the stored entries…");
  for (let i = 0; i < k; i++) if (i !== targetSub && storedFor(i)) skip[i] = true;
  const skipped = skip.filter(Boolean).length;
  stage(`swept ${skipped} stored entries ✓`);

  // (3) dispatch the sub-jobs (the foldCoordinator wave pattern)
  const answers = new Array(k);
  let next = 0;
  let summitsDone = 0;
  // THE PROGRESS LAW (, Dec 24): the workers report leaf counts as
  // they fold, not only when a sub completes. `subDone[i]` is what worker i
  // last reported.
  // THE BAR'S NUMBERS (Dec 24, the sub-summits make it matter): the total
  // is the leaves that FOLD, not the mountain's — 511 stored entries are
  // answers already (a read, no work), so the bar counts only the folding
  // subs' leaves (here: one 2,048-leaf entry). The old total (1,048,576)
  // made the bar show 88% at the start and 100% while it still folded.
  const folding = skip.filter((s) => !s).length;
  const totalLeaves = folding * subSpan;
  stage(`folding the leaf's entry (${folding} of ${k} subs)…`);
  const subDone = new Array(k).fill(0);
  const reportProgress = (i, done) => {
    if (done > subDone[i]) subDone[i] = done;
    if (onProgress) {
      let s = 0;
      for (let j = 0; j < k; j++) s += subDone[j];
      onProgress(s, totalLeaves);
    }
  };
  // THE FINE SPLIT (, Dec 25): the leaf's 2,048-leaf entry folds
  // on ONE worker today (~1 s in-page, but a worker's own 2,048-leaf fold
  // was where the 23 s live proof sat). Split the entry itself: fineSplit
  // workers, each folding subSpan/fineSplit leaves, their slice summits
  // stitched up to the entry's summit with the same T5 law. fineSplit=1 is
  // the old shape (one worker for the entry).
  //
  // fineSplit is a VARIABLE worker count (, Dec 25): the caller
  // passes what the machine has (navigator.hardwareConcurrency). The
  // geometry only allows a power of two that divides the entry evenly and
  // leaves slices of >= 2 leaves; anything else is clamped down to the
  // nearest legal value (never silently ignored — clamping keeps the
  // variable count honest).
  const split = clampFineSplit(fineSplit, subSpan);
  const slice = split > 1 ? subSpan / split : 0;
  const useFine = split > 1;

  // one worker over [startIdx, endIdx) with a local target ordinal
  const foldOne = (id, startIdx, endIdx, localOrd, onTick) => spawn(workerUrl).then((w) =>
    new Promise((resolve, reject) => {
      w.onmessage = (ev) => {
        const d = ev.data;
        // the worker's progress messages arrive alongside the final
        // answer: { id, progress: true, done, total } vs { id, ok, … }
        if (d && d.progress) { onTick?.(Number(d.done) || 0); return; }
        resolve(d);
      };
      w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
      const msg = { id, xpub, startIdx, endIdx, subSize };
      if (localOrd != null) msg.targetOrdinal = localOrd;
      w.postMessage(msg);
    }).then((a) => { w.terminate?.(); return a; }));

  const runWave = async () => {
    const wave = [];
    while (wave.length < Math.max(1, cap) && next < k) {
      const i = next++;
      if (skip[i]) {
        // the stored sub-summit answers for this sub — a read, not a fold.
        // It does NOT report progress: the bar counts the folding leaves only
        // (reportProgress would add a stored sub's span and overflow).
        answers[i] = { ok: true, summitHash: storedFor(i) };
        summitsDone++;
        continue;
      }
      wave.push((async () => {
        const start = leavesBefore + i * subSpan;
        const end = start + subSpan;
        if (!useFine) {
          const a = await foldOne(i, start, end, i === targetSub ? targetLocalOrdinal : null,
            (done) => reportProgress(i, done));
          if (!a.ok) throw new Error(`sub-chunk ${i} failed: ${a.error}`);
          answers[i] = a;
        } else {
          // fineSplit workers over the slices of the entry (slice = subSpan/fineSplit)
          const subPos = subPositions[i];
          const n = split;
          const slices = [];
          const sliceDone = new Array(n).fill(0);
          for (let j = 0; j < n; j++) {
            const sOff = start + j * slice;
            slices.push((async () => {
              const tOrd = (i === targetSub && Math.floor((targetLocalOrdinal - 1) / slice) === j)
                ? targetLocalOrdinal - j * slice : null;
              const a = await foldOne(j, sOff, sOff + slice, tOrd, (done) => {
                if (done > sliceDone[j]) sliceDone[j] = done;
                let s = 0; for (let q = 0; q < n; q++) s += sliceDone[q];
                reportProgress(i, Math.min(subSpan, s));
              });
              if (!a.ok) throw new Error(`sub-chunk ${i} slice ${j} failed: ${a.error}`);
              return a;
            })());
          }
          const res = await Promise.all(slices);
          // stitch the slice summits up to the entry's summit (T5 law)
          const subs = res.map((r, j) => ({
            pos: getSize(BigInt(start + j * slice)) + BigInt(2 * slice - 1),
            hash: r.summitHash,
          }));
          const tJ = Math.floor((targetLocalOrdinal - 1) / slice);
          const sliceSummitPos = subs[tJ].pos;
          const sliceLocal = res[tJ].localPath;
          if (!Array.isArray(sliceLocal)) throw new Error("fine split: the target slice carried no local path");
          const localPath = stitchSiblings({ localPath: sliceLocal, subSummitPos: sliceSummitPos,
            subs, summitPos: subPos, baseLeaf: start });
          // the entry's summit: climb from the slices — reuse stitch's climb
          // via a vetted hashBranch merge of the n slice summits
          let w = 0, peaks = null;
          for (let j = 0; j < n; j++) {
            const baseShift = getSize(BigInt(start));
            if (w === 0) { w = slice; peaks = [res[j].summitHash]; }
            else { const m = mergeState(w, peaks, res[j].summitHash, slice, baseShift);
              w = Number(m.newWidth); peaks = m.newPeaks; }
          }
          if (peaks.length !== 1) throw new Error("fine split: the slices did not merge to one summit");
          answers[i] = { ok: true, summitHash: peaks[0], localPath };
        }
        summitsDone++;
        reportProgress(i, subSpan); // the sub's last leaf is done
        onSummit?.(subSpan, summitsDone, k); // (leaves, done, total) — the progress bar's fraction
      })());
    }
    await Promise.all(wave);
  };
  while (next < k) await runWave();
  if (answers.some((a) => !a)) throw new Error("parallelProof: a sub-chunk never answered");

  // (4) stitch (T5's law) — the target sub's local path + the sub-summits
  stage("stitching the proof…");
  const subs = subPositions.map((pos, i) => ({ pos, hash: answers[i].summitHash }));
  const localPath = answers[targetSub].localPath;
  if (!Array.isArray(localPath)) throw new Error("parallelProof: the target sub-chunk carried no local path");
  const siblings = stitchSiblings({ localPath, subSummitPos: subPositions[targetSub], subs, summitPos, baseLeaf: leavesBefore });

  // (5) seal — the climb must land on the stored peak (the blob's peaks[summitIdx])
  stage("sealing the proof…");
  const leafPos = getLeafIndex(BigInt(ordinal));
  const leafDataHash = leafDataHashOf(xpub, ordinal);
  const peak = peaks ? peaks[summitIdx] : null;
  if (peak) verifyStitched({ leafOrdinal: ordinal, leafDataHash, siblings, peak });
  stage("proof sealed ✓");

  return {
    leafPosition: leafPos,
    summitPosition: summitPos,
    summitHash: peak ?? answers[targetSub].summitHash,
    siblings,
  };
}

// The leaf-data hash of one schedule window: derive the address from the
// lane stem xpub (the §V lane shape — stem.deriveChild(0).deriveChild(i))
// and apply the address recipe (keccak256(abi.encode(address))).
function leafDataHashOf(xpub, ordinal) {
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const addr = stem.deriveChild(0).deriveChild(ordinal - 1).address;
  return keccak256(AbiCoder.defaultAbiCoder().encode(["address"], [addr]));
}

function B(x) { return typeof x === "bigint" ? x : BigInt(x); }

