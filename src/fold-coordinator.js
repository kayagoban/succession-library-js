// fold-coordinator.js — folds a schedule's width by parts in workers,
// derivation-in-worker, and returns the root.
//
// The width is 2^n, so the tree is perfect: every aligned power-of-two
// block of leaves is a subtree whose root is that block folded in fixed
// order. Parts tile the width exactly; the root is the fixed-order fold
// of the part roots.
//
// The spawner is injected, so the same module drives Node worker_threads
// and browser Workers.

import { HDNodeWallet } from "ethers";
import { merkle_leafHash as merkleLeafHash } from "./merkle/tree.js";
import { merkle_buildPart } from "./merkle/slice.js";
import { merkle_foldPartRoots, merkle_partSizeFor, merkle_partRanges } from "./merkle/fold.js";

/// Node adapter for a worker script path.
/// A raw worker_threads Worker is an EventEmitter, not a MessagePort:
/// assigning `.onmessage` sets a property nothing fires. Wire the events.
export function nodeWorkerSpawner(url) {
  return async () => {
    const { Worker } = await import("node:worker_threads");
    const w = new Worker(url);
    let onmsg = null, onerr = null;
    w.on("message", (data) => { if (onmsg) onmsg({ data }); });
    w.on("error", (e) => { if (onerr) onerr({ message: e?.message || String(e) }); });
    return {
      postMessage: (m) => w.postMessage(m),
      set onmessage(f) { onmsg = f; },
      set onerror(f) { onerr = f; },
      terminate: () => w.terminate(),
    };
  };
}

/// Fold part `partIndex` of a schedule in-thread: derive its leaves from the
/// xpub (derivation-in-worker: no leaf array crosses a boundary), fold them
/// into the part root. Returns the 32-byte part root.
export function foldPartInThread({ xpub, partIndex, partSize }) {
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const fam = stem.deriveChild(0);
  const leafAt = (leafIndex) => merkleLeafHash(fam.deriveChild(leafIndex).address);
  const part = merkle_buildPart({ partIndex, partSize, leafAt });
  return part.root;
}

/// The coordinator: fan the width's parts across a pool, fold the part roots
/// into the root. Answers { root, width, partSize, partRoots }.
///
/// opts: { spawn, workerUrl?, xpub, width, partLeaves?, cap?, onSummit? }
/// The worker protocol (chunk-worker.js): in { id, xpub, partIndex, partSize }
/// out { id, ok, root } — one message, then quiet.
export async function foldCoordinator(opts) {
  const { spawn, xpub } = opts;
  const width = Number(opts.width);
  if (!Number.isFinite(width) || width < 1) throw new Error("foldCoordinator: width must be >= 1");
  if (!xpub || typeof xpub !== "string" || !/^(xpub|tpub)/.test(xpub))
    throw new Error("foldCoordinator: xpub required (base58 'xpub…'/'tpub…' string)");
  if ((width & (width - 1)) !== 0)
    throw new Error(`foldCoordinator: width ${width} must be a power of two`);

  const partSize = merkle_partSizeFor(width, opts.partLeaves ?? 2048);
  const ranges = merkle_partRanges(width, partSize);
  const cap = Math.max(1, Math.min(opts.cap ?? 8, ranges.length));
  const onSummit = opts.onSummit ?? null;

  // A pool: cap workers, spawned once, each taking the next free part.
  const results = new Array(ranges.length);
  let next = 0;

  // Ask one worker for one part: post the job, wait for its answer.
  const ask = (w, partIndex) =>
    new Promise((resolve, reject) => {
      const onMsg = (ev) => {
        const d = ev.data ?? ev;
        if (d && d.progress) return;        // ticks are not the answer
        w.onmessage = null;
        resolve(d);
      };
      w.onmessage = onMsg;
      w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
      w.postMessage({ id: partIndex, xpub, partIndex, partSize });
    });

  // One worker's whole life: take parts until none are left.
  const work = async (w) => {
    for (;;) {
      if (next >= ranges.length) return;
      const job = ranges[next++];
      const answer = await ask(w, job.partIndex);
      if (!answer.ok) throw new Error(`part ${job.partIndex} failed: ${answer.error}`);
      results[job.partIndex] = answer.root;
      onSummit?.(partSize);                 // the bridge sums LEAVES
      // Yield before the next job: without this the worker's message loop
      // never drains and the pool's workers run one at a time.
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  const pool = [];
  for (let i = 0; i < cap; i++) pool.push(await spawn(opts.workerUrl));
  try {
    await Promise.all(pool.map(work));
  } finally {
    for (const w of pool) w.terminate?.();
  }
  if (results.some((r) => !r)) throw new Error("foldCoordinator: a part never answered");

  const root = merkle_foldPartRoots(results);
  return { root, width, partSize, partRoots: results };
}

/// The SMP genesis: the same tree, fanned at SUB-CHUNK granularity.
///
/// A part is split into aligned `subSize`-leaf sub-chunks (a sub-chunk is a
/// subtree, so its root folds to the part root in fixed order). The pool
/// therefore holds sub-chunks, not parts: a 2^21 schedule with partLeaves
/// 2048 and subSize 1024 is 2048 sub-chunk jobs, so a small pool keeps
/// every core busy on work that cannot finish sooner than a sub-chunk.
///
/// opts: { xpub, width, partLeaves?, subSize?, cap?, spawn?, workerUrl?,
///         onSummit?, onProgress? }
/// The worker protocol is the same for both granularities: in
/// { id, xpub, startIdx, endIdx } out { root }. (The page-side bench worker
/// speaks this shape.)
export async function foldCoordinatorSMP(opts) {
  const { xpub } = opts;
  const width = Number(opts.width);
  if (!Number.isFinite(width) || width < 1) throw new Error("foldCoordinatorSMP: width must be >= 1");
  if (!xpub || typeof xpub !== "string") throw new Error("foldCoordinatorSMP: xpub required");
  if ((width & (width - 1)) !== 0)
    throw new Error(`foldCoordinatorSMP: width ${width} must be a power of two`);

  const partSize = merkle_partSizeFor(width, opts.partLeaves ?? 2048);
  const subSize = merkle_partSizeFor(partSize, opts.subSize ?? (partSize >> 1));
  const parts = width / partSize;
  const subsPerPart = partSize / subSize;
  const jobsCount = width / subSize;
  const cap = Math.max(1, Math.min(opts.cap ?? 8, jobsCount));
  const onSummit = opts.onSummit ?? null;
  const onProgress = opts.onProgress ?? null;

  // every sub-chunk is an aligned block: subRoot[i] is the fold of leaves
  // [i*subSize, (i+1)*subSize)
  const subRoots = new Array(jobsCount);
  let next = 0;

  const ask = (w, i) =>
    new Promise((resolve, reject) => {
      const onMsg = (ev) => {
        const d = ev.data ?? ev;
        if (d && d.progress) return;
        w.onmessage = null;
        resolve(d);
      };
      w.onmessage = onMsg;
      w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
      w.postMessage({ id: i, xpub, startIdx: i * subSize, endIdx: (i + 1) * subSize });
    });

  const work = async (w) => {
    for (;;) {
      if (next >= jobsCount) return;
      const i = next++;
      const answer = await ask(w, i);
      if (!answer.ok) throw new Error(`sub-chunk ${i} failed: ${answer.error}`);
      subRoots[i] = answer.root;
      onProgress?.(subSize, width);
      onSummit?.(subSize);
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  const pool = [];
  for (let i = 0; i < cap; i++) pool.push(await opts.spawn(opts.workerUrl));
  try {
    await Promise.all(pool.map(work));
  } finally {
    for (const w of pool) w.terminate?.();
  }
  if (subRoots.some((r) => !r)) throw new Error("foldCoordinatorSMP: a sub-chunk never answered");

  // fold the sub-roots into the part roots, then the part roots into the root
  const partRoots = new Array(parts);
  for (let p = 0; p < parts; p++) {
    partRoots[p] = merkle_foldPartRoots(subRoots.slice(p * subsPerPart, (p + 1) * subsPerPart));
  }
  const root = merkle_foldPartRoots(partRoots);
  return { root, width, partSize, subSize, partRoots, subRoots };
}

/// The in-thread fan (no workers): the same answer, used below threshold.
export function foldCoordinatorInThread({ xpub, width, partLeaves = 2048 }) {
  const partSize = merkle_partSizeFor(width, partLeaves);
  const ranges = merkle_partRanges(width, partSize);
  const partRoots = ranges.map((r) => foldPartInThread({ xpub, partIndex: r.partIndex, partSize }));
  return { root: merkle_foldPartRoots(partRoots), width, partSize, partRoots };
}

/// THE PARALLEL PROOF: the slice path for a leafIndex, built from the same
/// part fan-out. For the vanilla tree this is: build the slice's parts (in
/// workers when a pool is given), then merkle_pathInSlice → siblings. The answer is
/// { leafIndex, siblings } — the same shape serialProof returns.
///
/// opts: { spawn?, workerUrl?, xpub, width, leafIndex, partLeaves?, cap?,
///         subSize?, subsPerMountain?, onProgress?, onStage? }
/// The widen rule: a leaf's sibling path spans the whole tree above the
/// part level, so the slice must cover all parts — the fan-out builds every
/// part (the same work the mine does), then the path is one array walk.
export async function parallelProof(opts) {
  const { xpub, leafIndex } = opts;
  const width = Number(opts.width);
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= width)
    throw new Error(`parallelProof: leafIndex ${leafIndex} outside width ${width}`);
  const onProgress = opts.onProgress ?? null;
  const onStage = opts.onStage ?? null;

  onStage?.("fold");
  // Build the slice (all parts; the widen rule needs them for the upper path).
  const partSize = merkle_partSizeFor(width, opts.partLeaves ?? 2048);
  const ranges = merkle_partRanges(width, partSize);
  let parts;
  if (opts.spawn) {
    const cap = Math.max(1, Math.min(opts.cap ?? 8, ranges.length));
    parts = new Array(ranges.length);
    let next = 0;
    // A pool: cap workers, spawned once, each taking the next free part.
    // (Not spawn-per-part: 1024 spawns at 2^21 leaves was overhead the pool
    // removes. And yield between jobs: without the yield the worker's
    // message loop never drains and the pool's workers run one at a time —
    // the same two lessons foldCoordinator learned.)
    const ask = (w, partIndex) =>
      new Promise((resolve, reject) => {
        const onMsg = (ev) => {
          const d = ev.data ?? ev;
          if (d && d.progress) return;        // ticks are not the answer
          w.onmessage = null;
          resolve(d);
        };
        w.onmessage = onMsg;
        w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
        w.postMessage({ id: partIndex, xpub, partIndex, partSize });
      });
    const work = async (w) => {
      for (;;) {
        if (next >= ranges.length) return;
        const job = ranges[next++];
        const answer = await ask(w, job.partIndex);
        if (!answer.ok) throw new Error(`part ${job.partIndex} failed: ${answer.error}`);
        parts[job.partIndex] = answer.root;
        onProgress?.(partSize, width);
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    const pool = [];
    for (let i = 0; i < cap; i++) pool.push(await opts.spawn(opts.workerUrl));
    try {
      await Promise.all(pool.map(work));
    } finally {
      for (const w of pool) w.terminate?.();
    }
  } else {
    parts = ranges.map((r) => foldPartInThread({ xpub, partIndex: r.partIndex, partSize }));
    onProgress?.(width, width);
  }

  // THE THIN SLICE: merkle_pathInSlice needs only two things — the part
  // roots for the upper path (blockRoot reads p.root alone), and ONE part
  // grid for the local path of the target part (partPath reads node[h][j]).
  // The fan-out already produced the roots; building every part's grid here
  // would re-derive every leaf again on the main thread. So: roots-only
  // parts for the rest of the tree, and one built grid for the target.
  const { merkle_buildPart, merkle_pathInSlice } = await import("./merkle/slice.js");
  const { HDNodeWallet } = await import("ethers");
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const fam = stem.deriveChild(0);
  const leafAt = (i) => merkleLeafHash(fam.deriveChild(i).address);
  const targetPart = Math.floor(leafIndex / partSize);
  const partsMap = new Map();
  for (const r of ranges) {
    if (r.partIndex === targetPart) {
      partsMap.set(r.partIndex, merkle_buildPart({ partIndex: r.partIndex, partSize, leafAt }));
    } else {
      // roots-only stand-in: the upper path reads .root; no grid is built.
      partsMap.set(r.partIndex, { partIndex: r.partIndex, partSize, node: null, root: parts[r.partIndex] });
    }
  }
  const slice = { from: 0, to: width - 1, partSize, width, parts: partsMap, root: opts.root ?? null, leafAt };
  onStage?.("path");
  const p = merkle_pathInSlice(slice, leafIndex);
  return { leafIndex: p.leafIndex, siblings: p.siblings };
}
