// merkle/slice.js — the slice cache for the vanilla Merkle tree.
//
// The tree layer is OZ (merkle/tree.js); the slice cache is ours: OZ has no
// notion of a part, a slice, a partial path, or a roll.
//
// A leaf is named by its 0-based leafIndex — the same number OZ's getProof
// uses and the same number the blob carries. Window w <-> leafIndex w.
//
//   part   — a power-of-two block of leaves, a perfect subtree. Part i merkle_covers
//            leaves [i*partSize, (i+1)*partSize). Its local grid is a
//            perfect binary tree: level h (h = 0 leaves) has partSize >> h
//            nodes; the node at level h, index j (0-based, left-to-right) is
//            node[h][j]. The subtree root is node[log2(partSize)][0].
//   slice  — the cached parts for a leafIndex range [from, to] (0-based,
//            inclusive) plus the one stored root that merkle_covers them. Derived
//            data; never authoritative.
//   path   — the sibling path from a leaf to the root: log2(width) siblings,
//            bottom-up. Built from the slice's part grids and part roots.
//   seal   — merkle_verify the path lands on the stored root (= the record's root).
//
// THE WIDEN RULE: a sibling block above the part level may span several
// parts. If the slice does not hold those parts the path cannot be built
// and this module throws. A caller asking for a path must ensure the slice
// merkle_covers each sibling's span.
//
// The module knows nothing about xpubs or keys: the caller passes
// leafAt(leafIndex) -> 32-byte leaf hash (the double-keccak leaf hash of
// the derived address).

import { merkle_nodeHash } from "./tree.js";

const isPow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

function partCount(width, partSize) {
  if (!isPow2(partSize))
    throw new Error(`merkle: partSize ${partSize} must be a power of two`);
  if (!isPow2(width))
    throw new Error(`merkle: width ${width} must be a power of two`);
  if (width % partSize !== 0)
    throw new Error(`merkle: width ${width} is not a multiple of partSize ${partSize}`);
  return width / partSize;
}

/// Build one part's tree. node[h] is the array of 2^(log2(partSize)-h) nodes
/// at height h (h = 0 are the leaf hashes, h = log2(partSize) the part root).
export function merkle_buildPart({ partIndex, partSize, leafAt, leafStart = null }) {
  if (!Number.isInteger(partIndex) || partIndex < 0)
    throw new Error(`merkle: partIndex ${partIndex} must be a non-negative integer`);
  if (!isPow2(partSize))
    throw new Error(`merkle: partSize ${partSize} must be a power of two`);
  const levels = Math.log2(partSize);
  const node = new Array(levels + 1);
  node[0] = new Array(partSize);
  // leafStart: the absolute leaf index of the block's first leaf — for a
  // sub-block of a part (the fine split), where partIndex's own grid does
  // not apply. Absent, the grid is partIndex * partSize as before.
  const base = leafStart ?? partIndex * partSize;
  for (let j = 0; j < partSize; j++) {
    node[0][j] = leafAt(base + j); // 0-based leafIndex
  }
  for (let h = 1; h <= levels; h++) {
    const prev = node[h - 1];
    const cur = new Array(prev.length / 2);
    for (let j = 0; j < cur.length; j++) cur[j] = merkle_nodeHash(prev[2 * j], prev[2 * j + 1]);
    node[h] = cur;
  }
  return { partIndex, partSize, node, root: node[levels][0] };
}

/// Build a slice: the parts covering leafIndex range [from, to] (0-based,
/// inclusive). Returns { from, to, partSize, width, parts, root, leafAt }.
/// root is the stored root (the authority); it may be null (caller seals later).
export function merkle_buildSlice({ from, to, partSize, leafAt, width, root }) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from)
    throw new Error(`merkle: bad slice range [${from}, ${to}]`);
  partCount(width, partSize);
  if (to >= width) throw new Error(`merkle: to ${to} outside width ${width}`);
  const firstPart = Math.floor(from / partSize);
  const lastPart = Math.floor(to / partSize);
  const parts = new Map();
  for (let pi = firstPart; pi <= lastPart; pi++) {
    parts.set(pi, merkle_buildPart({ partIndex: pi, partSize, leafAt }));
  }
  return { from, to, partSize, width, parts, root: root ?? null, leafAt: leafAt ?? null };
}

/// Build a THIN slice: the same returned shape as merkle_buildSlice, but the
/// parts that are not the leaf's own are roots-only stand-ins
/// ({partIndex, partSize, node:null, root: partRoots[pi]}) — the upper path
/// reads .root alone, so the rest of the tree need not be folded again.
/// The leaf's own part is still a full grid (its local path needs node[h][j]).
///
/// partRoots: the stored part roots, one per part (width/partSize).
/// targetLeafIndex: the leaf whose part gets a full grid.
/// merkle_buildSlice (the whole-tree slice) is left untouched beside this.
export function merkle_buildThinSlice({ from, to, partSize, leafAt, width, root, partRoots, targetLeafIndex }) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from)
    throw new Error(`merkle: bad slice range [${from}, ${to}]`);
  const n = partCount(width, partSize);
  if (to >= width) throw new Error(`merkle: to ${to} outside width ${width}`);
  if (!Array.isArray(partRoots) || partRoots.length !== n)
    throw new Error(`merkle: partRoots length ${partRoots?.length} does not match ${n} parts (width ${width} / partSize ${partSize})`);
  const firstPart = Math.floor(from / partSize);
  const lastPart = Math.floor(to / partSize);
  const leafPart = Math.floor(targetLeafIndex / partSize);
  const parts = new Map();
  for (let pi = firstPart; pi <= lastPart; pi++) {
    if (pi === leafPart) {
      parts.set(pi, merkle_buildPart({ partIndex: pi, partSize, leafAt }));
    } else {
      parts.set(pi, { partIndex: pi, partSize, node: null, root: partRoots[pi] });
    }
  }
  return { from, to, partSize, width, parts, root: root ?? null, leafAt: leafAt ?? null };
}

/// THE FINE SPLIT — the leaf's path when its own part is folded in `split`
/// aligned sub-blocks (each partSize/split leaves) instead of whole.
///
/// The tree is perfect, so this needs no stitch of the MMR kind: a sub-block
/// is a perfect subtree, its root is a leaf-block fold, and the sub-roots
/// fold exactly like part roots do. The leaf's sibling path is:
///   (a) its local path inside its sub-block      — partPath of the sub grid
///   (b) the sibling sub-roots, level by level    — the k sub-roots folded
///   (c) the part-level siblings up to the root   — upperPath of the slice
///
/// split: a power of two dividing partSize (>= 2 leaves per sub-block).
/// subRoots: the k sub-block roots of the leaf's part, in order (from worker
///           folds — the caller supplies them; this function hashes nothing
///           beyond the k-value folds of (b)).
/// Returns { leafIndex, leafDataHash, siblings } — same shape as
/// merkle_pathInSlice.
export function merkle_fineSlice({ slice, leafIndex, split, subRoots }) {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= slice.width)
    throw new Error(`merkle: leafIndex ${leafIndex} outside width ${slice.width}`);
  const partSize = slice.partSize;
  if (!Number.isInteger(split) || split < 2 || (split & (split - 1)) !== 0)
    throw new Error(`merkle: split ${split} must be a power of two >= 2`);
  if (partSize % split !== 0)
    throw new Error(`merkle: split ${split} does not divide partSize ${partSize}`);
  const subSize = partSize / split;
  if (subSize < 2) throw new Error(`merkle: sub-block ${subSize} < 2 leaves`);
  if (!Array.isArray(subRoots) || subRoots.length !== split)
    throw new Error(`merkle: subRoots length ${subRoots?.length} does not match split ${split}`);

  const pi = Math.floor(leafIndex / partSize);
  const part = slice.parts.get(pi);
  if (!part) throw new Error(`merkle: part ${pi} not in slice`);
  const localIndex = leafIndex - pi * partSize;
  const subIndex = Math.floor(localIndex / subSize);
  const subLocal = localIndex - subIndex * subSize;

  // (a) the leaf's path inside its sub-block: build only that sub-block's grid.
  const subPart = merkle_buildPart({
    partIndex: pi * split + subIndex, partSize: subSize, leafAt: slice.leafAt,
    leafStart: leafIndex - subLocal,
  });
  const tail = partPath(subPart, subLocal);
  // sub-block sibling roots inside the part: at level k the sub-block's
  // sibling is another sub-block root; fold the k roots to the part root as
  // upperPath's blockRoot does for part roots.
  const siblingsUp = [];
  let block = subIndex;
  let span = 1;
  let level = subRoots.slice();
  while (level.length > 1) {
    const sib = block ^ 1;
    siblingsUp.push(level[sib]);
    block = block >> 1;
    span *= 2;
    const next = new Array(level.length / 2);
    for (let i = 0; i < level.length; i += 2) next[i / 2] = merkle_nodeHash(level[i], level[i + 1]);
    level = next;
  }
  const upper = upperPath(slice, pi);
  const leafDataHash = slice.leafAt ? slice.leafAt(leafIndex) : subPart.node[0][subLocal];
  return { leafIndex, partIndex: pi, leafDataHash, siblings: [...tail, ...siblingsUp, ...upper] };
}

/// The sibling path of a leaf inside its part: bottom-up siblings from
/// the leaf's level to the part root. Only array reads — no hashing.
function partPath(part, localIndex) {
  const levels = Math.log2(part.partSize);
  const siblings = [];
  let idx = localIndex; // 0-based index within the level
  for (let h = 0; h < levels; h++) {
    siblings.push(part.node[h][idx ^ 1]); // the other child at this level
    idx = idx >> 1;
  }
  return siblings;
}

/// Resolve the hash of an aligned block of `count` parts starting at part
/// `start` — from the slice's parts, when all of them are present, or from
/// the slice's root when the block is the whole tree. Returns null when the
/// slice cannot supply it (the caller throws — never guesses).
function blockRoot(slice, start, count) {
  if (count === slice.width / slice.partSize && start === 0) {
    if (slice.root) return slice.root; // the top itself
  }
  let level = [];
  for (let k = 0; k < count; k++) {
    const p = slice.parts.get(start + k);
    if (!p) return null;
    level.push(p.root);
  }
  while (level.length > 1) {
    const next = new Array(level.length / 2);
    for (let k = 0; k < level.length; k += 2) next[k / 2] = merkle_nodeHash(level[k], level[k + 1]);
    level = next;
  }
  return level[0];
}

/// The sibling path from a part root up to the main root. At level k the
/// leaf's block spans `span = 2^k` parts; the sibling is the hash of the
/// paired `span`-part block.
function upperPath(slice, partIndex) {
  const partSize = slice.partSize;
  const count = slice.width / partSize;
  const siblings = [];
  let span = 1;
  let block = partIndex;
  while (span < count) {
    const siblingBlock = block ^ 1;
    const h = blockRoot(slice, siblingBlock * span, span);
    if (h === null) {
      throw new Error(
        `merkle: sibling block (parts ${siblingBlock * span}..${siblingBlock * span + span - 1}) ` +
        `is not covered by the slice; widen the slice`);
    }
    siblings.push(h);
    block = block >> 1;
    span *= 2;
  }
  return siblings;
}

/// The full proof for a leafIndex: siblings bottom-up, all the way to root.
/// Returns { leafIndex, leafDataHash, siblings, partIndex }.
export function merkle_pathInSlice(slice, leafIndex) {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= slice.width)
    throw new Error(`merkle: leafIndex ${leafIndex} outside width ${slice.width}`);
  const pi = Math.floor(leafIndex / slice.partSize);
  const part = slice.parts.get(pi);
  if (!part) throw new Error(`merkle: part ${pi} not in slice (merkle_covers ${slice.from}..${slice.to})`);
  const localIndex = leafIndex - pi * slice.partSize; // 0-based within part
  const siblings = partPath(part, localIndex).concat(upperPath(slice, pi));
  const leafDataHash = slice.leafAt ? slice.leafAt(leafIndex) : part.node[0][localIndex];
  return { leafIndex, partIndex: pi, leafDataHash, siblings };
}

/// Rebuild the root from a leaf hash and its siblings (the merkle_climb).
export function merkle_climb(leafHashBytes, siblings) {
  let cur = leafHashBytes;
  for (const s of siblings) cur = merkle_nodeHash(cur, s);
  return cur;
}

/// Verify a slice path against the stored root: merkle_climb with the siblings and
/// compare to the root. Throws on mismatch. (The seal.)
export function merkle_verifySlicePath(slice, leafIndex, storedRoot) {
  const p = merkle_pathInSlice(slice, leafIndex);
  const up = merkle_climb(p.leafDataHash, p.siblings);
  if (up.toLowerCase() !== String(storedRoot).toLowerCase())
    throw new Error(`merkle: slice path for ${leafIndex} lands on ${up}, not root ${storedRoot}`);
  return p;
}

/// Roll the slice: keep the parts the new range still needs, build the tail.
/// Parts present in both ranges are copied by reference (no re-build).
export function merkle_rollSlice(slice, { from, to, leafAt, width, root }) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from)
    throw new Error(`merkle: bad roll range [${from}, ${to}]`);
  const w = width ?? slice.width;
  const firstPart = Math.floor(from / slice.partSize);
  const lastPart = Math.floor(to / slice.partSize);
  const parts = new Map();
  for (let pi = firstPart; pi <= lastPart; pi++) {
    const kept = slice.parts.get(pi);
    parts.set(pi, kept ? kept : merkle_buildPart({ partIndex: pi, partSize: slice.partSize, leafAt }));
  }
  return {
    from, to, partSize: slice.partSize, width: w, parts,
    root: root ?? slice.root ?? null,
    leafAt: leafAt ?? slice.leafAt ?? null,
  };
}

/// Whether the slice holds the part a leafIndex falls in.
export function merkle_covers(slice, leafIndex) {
  const pi = Math.floor(leafIndex / slice.partSize);
  return slice.parts.has(pi);
}
