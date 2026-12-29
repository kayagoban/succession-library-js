// merkle/cache.js — the slice-cache builder for the vanilla Merkle tree:
// the phone app's cache, in the units a phone app thinks in.
//
// The raw slice primitives live in merkle/slice.js (buildSlice / rollSlice /
// pathInSlice / verifySlicePath — leaf indices, leafAt callbacks, Maps).
// This module is the convenience layer on top, shaped for a wallet session:
//
//   - you hand it the ARTIFACT (the mined schedule record), not a leafAt
//     closure — the leaf derivation comes from leanLeafHashAt(artifact);
//   - you name a WINDOW RANGE (fromWindow/toWindow, 0-based, inclusive) —
//     window w is leafIndex w (windowOf(height)); validityWindow is chain
//     arithmetic, the tree only knows leaf indices;
//   - you get a PLAIN-JSON slice back (serializeSlice) — no Maps, no
//     closures, no functions — storable in chrome.storage / localStorage
//     and revivable with deserializeSlice;
//   - rollSliceForWindows extends or shifts the cache, keeping every part
//     the new range still needs BY REFERENCE (no re-derivation of live
//     parts — C5 pins the leafAt call count).
//
// THE AUTHORITY LAW (carried from the MMR era's design, unchanged): the
// slice is derived data, never a second opinion. The artifact's `root` is
// the authority; every path from the cache is sealed against it with
// merkle_verifySlicePath, and a stale or corrupt slice fails THERE, loudly,
// and never ships a wrong path.
//
// NOTHING HERE RUNS AT GENESIS. Genesis is the mine's business; the cache
// is built after, on demand (or as a background job on wake), and rolled
// forward as the signing windows advance.

import { leanLeafHashAt } from "../artifact.js";
import {
  merkle_buildPart, merkle_pathInSlice,
} from "./slice.js";

const isInt = (n) => Number.isInteger(n) && n >= 0;

/// Assert the artifact is the fast-proof artifact (partSize + partRoots
/// present). The slice cache is meaningful only on top of a schedule whose
/// parts are known.
function assertFastArtifact(a, who) {
  if (!a || a.kind !== "lean")
    throw new Error(`${who}: the artifact must be the mined lean record`);
  if (!Number.isInteger(a.partSize) || a.partSize <= 0)
    throw new Error(`${who}: artifact has no partSize — re-mine with mineXpubFast`);
  if (!Array.isArray(a.partRoots))
    throw new Error(`${who}: artifact has no partRoots — re-mine with mineXpubFast`);
}

function windowsToLeaves(a, fromWindow, toWindow) {
  if (!isInt(fromWindow) || !isInt(toWindow) || toWindow < fromWindow)
    throw new Error(`buildSliceForWindows: bad window range [${fromWindow}, ${toWindow}]`);
  if (toWindow >= a.width)
    throw new Error(
      `buildSliceForWindows: window ${toWindow} is outside the schedule (width ${a.width} windows)`);
  return { from: fromWindow, to: toWindow };
}

/// A slice that PROVES, not just stores. Besides the full grids of every
/// part the window range touches, it carries roots-only stand-ins for every
/// OTHER part of the tree (from the artifact's partRoots) — so upperPath's
/// sibling blocks resolve from the cache/artifact alone and any leaf inside
/// the range proves with ZERO derivation and ZERO folding. This is the
/// whole point of a phone cache: the parts it holds are its working set;
/// the rest of the tree rides in as 32-byte roots it already had.
function provingSlice({ artifact, from, to, leafAt, root, fromWindow, toWindow, keepParts = null }) {
  const { partSize, width, partRoots } = artifact;
  // THE FULL SPAN, the thin trick: the slice's [from, to] cover the whole
  // tree (sign.js's serialProofFast does the same) so upperPath always
  // resolves — every non-live part is a roots-only stand-in from the
  // artifact's partRoots (32 bytes each, zero derivation). The window
  // range's live parts are full grids; everything else rides in as roots.
  // The caller's [fromWindow, toWindow] is recorded on the slice as
  // fromWindow/toWindow (bookkeeping only — covering them is guaranteed
  // by the live parts).
  const n = width / partSize;
  const parts = new Map();
  for (let pi = 0; pi < n; pi++) {
    parts.set(pi, { partIndex: pi, partSize, node: null, root: partRoots[pi] });
  }
  const firstPart = Math.floor(from / partSize);
  const lastPart = Math.floor(to / partSize);
  for (let pi = firstPart; pi <= lastPart; pi++) {
    // keepParts: live grids a roll carried over by reference — take them
    // as they are (by reference: the object identity is the promise).
    const kept = keepParts && keepParts.get ? keepParts.get(pi) : null;
    if (kept && kept.node) {
      parts.set(pi, kept);
      continue;
    }
    parts.set(pi, merkle_buildPart({ partIndex: pi, partSize, leafAt }));
  }
  return {
    from: 0, to: width - 1, partSize, width, parts,
    root: root === undefined ? (artifact.root ?? null) : root, leafAt,
    fromWindow: fromWindow ?? null, toWindow: toWindow ?? null,
  };
}

/// Build a cache for a WINDOW RANGE. Windows are 0-based and inclusive on
/// both ends; window w corresponds to leafIndex w of the schedule tree.
///
///   buildSliceForWindows({ artifact, fromWindow: 0, toWindow: 539 })
///
/// Returns the slice { from, to, partSize, width, parts, root } where
/// from/to are LEAF indices covering the requested windows (each range
/// edge rounds out to whole parts — a part is cached whole or not at all),
/// `parts` is the part-map (raw; serializeSlice flattens it for storage),
/// and `root` is the artifact's root (the seal's authority).
///
/// opts.root — omit to seal against the artifact's root (the normal case);
/// opts.leafAt — a custom leaf-hash accessor (defaults to leanLeafHashAt).
export function buildSliceForWindows({ artifact, fromWindow, toWindow, root, leafAt }) {
  assertFastArtifact(artifact, "buildSliceForWindows");
  const { from, to } = windowsToLeaves(artifact, fromWindow, toWindow);
  const leafFn = leafAt ?? leanLeafHashAt(artifact);
  return provingSlice({
    artifact, from, to, leafAt: leafFn,
    root: root === undefined ? artifact.root : root,
    fromWindow, toWindow,
  });
}

/// Extend or shift the cache to a new window range. Full grids the new
/// range still needs are kept by reference (no re-derivation — the cheap
/// case a wake-up hits); grids it has dropped are forgotten; grids it
/// newly needs are built. Roots-only stand-ins cover the whole tree either
/// way, so every leaf inside the range still proves with no folding.
export function rollSliceForWindows({ slice, artifact, fromWindow, toWindow, root, leafAt }) {
  assertFastArtifact(artifact, "rollSliceForWindows");
  const { from, to } = windowsToLeaves(artifact, fromWindow, toWindow);
  const leafFn = leafAt ?? (slice.leafAt ?? leanLeafHashAt(artifact));
  const partSize = artifact.partSize;
  const firstPart = Math.floor(from / partSize);
  const lastPart = Math.floor(to / partSize);
  // the roots-only stand-ins (cheap, already in the artifact) refresh
  // wholesale; the live grids survive only where the new range wants them.
  const fresh = provingSlice({
    artifact, from, to, leafAt: leafFn,
    root: root === undefined ? (slice.root ?? artifact.root) : root,
    keepParts: slice.parts,
  });
  fresh.fromWindow = fromWindow;
  fresh.toWindow = toWindow;
  return fresh;
}

/// Does the cache cover this window's leaf? (The live-grid test: a
/// stand-in part cannot prove, only supply upper-path roots.)
export function sliceCoversWindow(slice, windowIndex) {
  if (!Number.isInteger(windowIndex) || windowIndex < 0 || windowIndex >= slice.width)
    return false;
  const part = slice.parts.get(Math.floor(windowIndex / slice.partSize));
  return Boolean(part && part.node);
}

/// Serialize a slice to a plain-JSON STRING for storage (chrome.storage /
/// localStorage / IndexedDB). The part maps become
///   { "<partIndex>": { "<level>": ["hash", …], … }, … }
/// — every key a string, every value a string or array of strings: the
/// shape JSON round-trips without loss and without revivers.
export function serializeSlice(slice) {
  const parts = {};
  for (const [pi, part] of slice.parts) {
    const node = part.node
      ? Object.fromEntries(part.node.map((lvl, h) => [h, lvl]))
      : null; // a roots-only stand-in: no grid, keep the root
    parts[pi] = { partIndex: pi, partSize: part.partSize, root: part.root, node };
  }
  return JSON.stringify({
    v: 1,
    from: slice.from, to: slice.to,
    fromWindow: slice.fromWindow ?? null, toWindow: slice.toWindow ?? null,
    partSize: slice.partSize, width: slice.width,
    root: slice.root,
    parts,
  });
}

/// Revive a stored slice (the object JSON.parse returned). The revived
/// slice's parts carry plain arrays where the live slice carries them too;
/// merkle_pathInSlice / merkle_verifySlicePath work identically on both.
export function deserializeSlice(obj) {
  if (!obj || obj.v !== 1) throw new Error("deserializeSlice: not a v1 slice");
  const parts = new Map();
  for (const key of Object.keys(obj.parts)) {
    const p = obj.parts[key];
    parts.set(Number(key), {
      partIndex: p.partIndex, partSize: p.partSize, root: p.root,
      node: p.node ?? null,
    });
  }
  return { from: obj.from, to: obj.to, partSize: obj.partSize, width: obj.width, root: obj.root, parts, leafAt: null,
    fromWindow: obj.fromWindow ?? null, toWindow: obj.toWindow ?? null };
}
