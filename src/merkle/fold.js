// merkle/fold.js — the fold layer: the schedule's root, built from parts.
//
// The width is 2^n, so the tree is perfect: every aligned power-of-two
// block of leaves is a subtree whose root is that block folded in fixed
// order. Parts tile the width exactly; the root is the fixed-order fold
// of the part roots.
//
//   merkle_buildPart(partIndex, partSize, leafAt)  — one part's grid (slice.js)
//   merkle_foldPartRoots(partRoots)                — fold the part roots, fixed order

import { merkle_nodeHash } from "./tree.js";

/// Fold an array of 2^n hashes in fixed order (pair 2i with 2i+1).
export function merkle_foldHashes(hashes) {
  let level = hashes.slice();
  if (level.length === 0) throw new Error("merkle: cannot fold an empty hash list");
  if ((level.length & (level.length - 1)) !== 0)
    throw new Error(`merkle: hash list length ${level.length} is not a power of two`);
  while (level.length > 1) {
    const next = new Array(level.length / 2);
    for (let i = 0; i < level.length; i += 2) next[i / 2] = merkle_nodeHash(level[i], level[i + 1]);
    level = next;
  }
  return level[0];
}

/// The root of a schedule from its part roots (a power-of-two list).
export function merkle_foldPartRoots(partRoots) {
  return merkle_foldHashes(partRoots);
}

/// The leaf count per part, from a width (power of two) and a wanted
/// partLeaves: the largest power of two <= min(partLeaves, width) that
/// divides width.
export function merkle_partSizeFor(width, want = 2048) {
  if (!Number.isInteger(width) || width < 1 || (width & (width - 1)) !== 0)
    throw new Error(`merkle: width ${width} must be a power of two`);
  let p = Math.min(want, width);
  while ((p & (p - 1)) !== 0) p = p & (p - 1);
  while (p > width) p >>= 1;
  return Math.max(1, p);
}

/// The part boundaries for a width and part size: part i merkle_covers leaves
/// [i*partSize, (i+1)*partSize). Number of parts = width / partSize.
export function merkle_partRanges(width, partSize) {
  const n = width / partSize;
  const out = [];
  for (let i = 0; i < n; i++) out.push({ partIndex: i, from: i * partSize, to: (i + 1) * partSize - 1 });
  return out;
}
