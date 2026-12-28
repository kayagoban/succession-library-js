// merkle/fold.js — the fold layer: the schedule's root, built from parts.
//
// THE JOB (what the old fold-coordinator/fold-range existed to do):
//   given a stem xpub and a width (a power of two), fold the schedule's
//   leaves into the root — in workers, derivation-in-worker (the memory
//   law), answering one hash per part.
//
// THE VANILLA TREE MAKES THIS SIMPLE. The width is 2^n (ruling 1), so the
// tree is perfect: every aligned power-of-two block of leaves is a subtree
// whose root is just that block folded in fixed order. Parts tile the
// width exactly; no part can cross a "mountain" (there are none); the root
// is the fixed-order fold of the part roots.
//
//   buildPart(partIndex, partSize, leafAt)  — one part's grid (slice.js)
//   foldPartRoots(partRoots)                — fold the part roots, fixed order
//
// The old alignment law, the sub-summit merge chain, peakBagging and the
// sub-chunk shift arithmetic are all gone: none of them had a meaning once
// the schedule is a perfect tree.

import { nodeHash } from "./tree.js";

/// Fold an array of 2^n hashes in fixed order (pair 2i with 2i+1).
export function foldHashes(hashes) {
  let level = hashes.slice();
  if (level.length === 0) throw new Error("merkle: cannot fold an empty hash list");
  if ((level.length & (level.length - 1)) !== 0)
    throw new Error(`merkle: hash list length ${level.length} is not a power of two`);
  while (level.length > 1) {
    const next = new Array(level.length / 2);
    for (let i = 0; i < level.length; i += 2) next[i / 2] = nodeHash(level[i], level[i + 1]);
    level = next;
  }
  return level[0];
}

/// The root of a schedule from its part roots (a power-of-two list).
export function foldPartRoots(partRoots) {
  return foldHashes(partRoots);
}

/// The leaf count per part, from a width (power of two) and a wanted
/// partLeaves: the largest power of two <= min(partLeaves, width) that
/// divides width.
export function partSizeFor(width, want = 2048) {
  if (!Number.isInteger(width) || width < 1 || (width & (width - 1)) !== 0)
    throw new Error(`merkle: width ${width} must be a power of two`);
  let p = Math.min(want, width);
  while ((p & (p - 1)) !== 0) p = p & (p - 1);
  while (p > width) p >>= 1;
  return Math.max(1, p);
}

/// The part boundaries for a width and part size: part i covers leaves
/// [i*partSize, (i+1)*partSize). Number of parts = width / partSize.
export function partRanges(width, partSize) {
  const n = width / partSize;
  const out = [];
  for (let i = 0; i < n; i++) out.push({ partIndex: i, from: i * partSize, to: (i + 1) * partSize - 1 });
  return out;
}
