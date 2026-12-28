// fold-coordinator.js — THE FAN-OUT: folds a schedule's width by parts in
// workers, derivation-in-worker, and returns the root.
//
// THE VANILLA TREE (the MMR is retired): the width is 2^n (ruling 1), the
// tree is perfect, and every aligned power-of-two block of leaves is a
// subtree whose root is that block folded in fixed order. Parts tile the
// width exactly; the root is the fixed-order fold of the part roots.
//
// The job the old coordinator did is unchanged in spirit — fan a big width
// across workers, report progress in leaves, answer the root — but the
// machinery it needed (binary expansion, the alignment law, the sub-summit
// merge chain, peakBagging) is gone: a part is a subtree, no part can
// "cross a mountain", and the merge is one fold of part roots.
//
// Runtime-neutral by construction: the spawner is injected, so the same
// module drives Node worker_threads and browser Workers.

import { HDNodeWallet } from "ethers";
import { leafHash as merkleLeafHash } from "./merkle/tree.js";
import { buildPart } from "./merkle/slice.js";
import { foldPartRoots, partSizeFor, partRanges } from "./merkle/fold.js";

/// Node adapter for a worker script path (mirrors the old shape).
export function nodeWorkerSpawner(url) {
  return async () => {
    const { Worker } = await import("node:worker_threads");
    const w = new Worker(url);
    return {
      postMessage: (m) => w.postMessage(m),
      set onmessage(f) { w.onmessage = (ev) => f({ data: ev.data }); },
      set onerror(f) { w.onerror = (e) => f({ message: e?.message || String(e) }); },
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
  const part = buildPart({ partIndex, partSize, leafAt });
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

  const partSize = partSizeFor(width, opts.partLeaves ?? 2048);
  const ranges = partRanges(width, partSize);
  const cap = Math.max(1, Math.min(opts.cap ?? 8, ranges.length));
  const onSummit = opts.onSummit ?? null;

  // A pool: one spawned worker per part, in cap-sized waves.
  const results = new Array(ranges.length);
  let next = 0;
  const runWave = async () => {
    const wave = [];
    while (wave.length < cap && next < ranges.length) {
      const job = ranges[next++];
      wave.push((async () => {
        const w = await spawn(opts.workerUrl);
        const answer = await new Promise((resolve, reject) => {
          w.onmessage = (ev) => {
            const d = ev.data ?? ev;
            if (d && d.progress) return;      // ticks are not the answer
            resolve(d);
          };
          w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
          w.postMessage({ id: job.partIndex, xpub, partIndex: job.partIndex, partSize });
        });
        w.terminate?.();
        if (!answer.ok) throw new Error(`part ${job.partIndex} failed: ${answer.error}`);
        results[job.partIndex] = answer.root;
        onSummit?.(partSize);               // the bridge sums LEAVES
      })());
    }
    await Promise.all(wave);
  };
  while (next < ranges.length) await runWave();
  if (results.some((r) => !r)) throw new Error("foldCoordinator: a part never answered");

  const root = foldPartRoots(results);
  return { root, width, partSize, partRoots: results };
}

/// The in-thread fan (no workers): the same answer, used below threshold.
export function foldCoordinatorInThread({ xpub, width, partLeaves = 2048 }) {
  const partSize = partSizeFor(width, partLeaves);
  const ranges = partRanges(width, partSize);
  const partRoots = ranges.map((r) => foldPartInThread({ xpub, partIndex: r.partIndex, partSize }));
  return { root: foldPartRoots(partRoots), width, partSize, partRoots };
}

/// THE PARALLEL PROOF: the slice path for a leafIndex, built from the same
/// part fan-out. For the vanilla tree this is: build the slice's parts (in
/// workers when a pool is given), then pathInSlice → siblings. The answer is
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
  const partSize = partSizeFor(width, opts.partLeaves ?? 2048);
  const ranges = partRanges(width, partSize);
  let parts;
  if (opts.spawn) {
    const cap = Math.max(1, Math.min(opts.cap ?? 8, ranges.length));
    parts = new Array(ranges.length);
    let next = 0;
    const runWave = async () => {
      const wave = [];
      while (wave.length < cap && next < ranges.length) {
        const job = ranges[next++];
        wave.push((async () => {
          const w = await opts.spawn(opts.workerUrl);
          const answer = await new Promise((resolve, reject) => {
            w.onmessage = (ev) => {
              const d = ev.data ?? ev;
              if (d && d.progress) return;
              resolve(d);
            };
            w.onerror = (e) => reject(new Error("chunk-worker error: " + (e.message || e)));
            w.postMessage({ id: job.partIndex, xpub, partIndex: job.partIndex, partSize });
          });
          w.terminate?.();
          if (!answer.ok) throw new Error(`part ${job.partIndex} failed: ${answer.error}`);
          parts[job.partIndex] = answer.root;
          onProgress?.(partSize, width);
        })());
      }
      await Promise.all(wave);
    };
    while (next < ranges.length) await runWave();
  } else {
    parts = ranges.map((r) => foldPartInThread({ xpub, partIndex: r.partIndex, partSize }));
    onProgress?.(width, width);
  }

  // The parts' roots become the slice's parts: build each part's grid so the
  // local path can be read. (The roots are already in hand; buildPart
  // re-derives the part grid — necessary because pathInSlice reads the grid.)
  // The leaf hashes are derived only for the target part.
  const { buildSlice, pathInSlice } = await import("./merkle/slice.js");
  const { HDNodeWallet } = await import("ethers");
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const fam = stem.deriveChild(0);
  const leafAt = (i) => merkleLeafHash(fam.deriveChild(i).address);
  const slice = buildSlice({ from: 0, to: width - 1, partSize, leafAt, width });
  // Fill the part roots from the fan-out (slice.parts' roots must match).
  for (const r of ranges) {
    const p = slice.parts.get(r.partIndex);
    if (p) p.root = parts[r.partIndex];
  }
  onStage?.("path");
  const p = pathInSlice(slice, leafIndex);
  return { leafIndex: p.leafIndex, siblings: p.siblings };
}
