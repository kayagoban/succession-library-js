// fold-range.js — the worker's engine: fold a leaf range [startIdx, endIdx)
// into a part root, deriving its own leaves (no leaf array crosses a
// message boundary).
//
// The width is 2^n, so the tree is perfect. A range that is a power-of-two
// leaf block is a subtree; its root is that block folded in fixed order.
//
// foldRange({ xpub, startIdx, endIdx, subSize?, targetLeafIndex?, onProgress? })
//   -> { startIdx, endIdx, partSize, root, leafCount, localPath? }
// If targetLeafIndex is inside the range, localPath carries the sibling path
// from that leaf to the range's root (the same {siblings} shape the sign
// path consumes, but within this range — the caller stitches ranges by
// folding their roots, not by hash paths).

import { HDNodeWallet } from "ethers";
import { merkle_leafHash as merkleLeafHash } from "./merkle/tree.js";
import { merkle_buildPart, merkle_pathInSlice } from "./merkle/slice.js";
import { windowStartJS } from "./lanes.js";

export async function foldRange({ xpub, startIdx, endIdx, subSize = 1024, targetLeafIndex = null, onProgress = null, scheduleOrigin, validityWindow }) {
  if (scheduleOrigin == null || validityWindow == null)
    throw new Error("foldRange: scheduleOrigin and validityWindow required (the block clock names the leaf)");
  const start = Number(startIdx), end = Number(endIdx);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start)
    throw new Error(`foldRange: bad range [${startIdx}, ${endIdx})`);
  const leafCount = end - start;
  if ((leafCount & (leafCount - 1)) !== 0)
    throw new Error(`foldRange: range length ${leafCount} is not a power of two`);
  if (!xpub || typeof xpub !== "string") throw new Error("foldRange: xpub required");
  if (targetLeafIndex != null && (targetLeafIndex < start || targetLeafIndex >= end))
    throw new Error(`foldRange: targetLeafIndex ${targetLeafIndex} outside [${start}, ${end})`);

  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const fam = stem.deriveChild(0);
  const leafAt = (i) => merkleLeafHash(fam.deriveChild(windowStartJS(scheduleOrigin, validityWindow, i)).address);

  // A range is a part of the global schedule at partSize = leafCount, starting
  // at partIndex = start / leafCount (it must be aligned).
  if (start % leafCount !== 0)
    throw new Error(`foldRange: range start ${start} is not aligned to its length ${leafCount}`);
  const partIndex = start / leafCount;
  const part = merkle_buildPart({ partIndex, partSize: leafCount, leafAt });
  onProgress?.(leafCount, leafCount);

  let localPath = null;
  if (targetLeafIndex != null) {
    const slice = {
      from: start, to: end - 1, partSize: leafCount, width: end, parts: new Map([[partIndex, part]]),
      root: null, leafAt,
    };
    // merkle_pathInSlice works on absolute leafIndex; our partIndex is relative to
    // this start (start/leafCount), which is 0 for a range beginning the tree.
    // For a local path within this range we read the part grid directly.
    const localIndex = targetLeafIndex - start;
    const siblings = [];
    let idx = localIndex;
    let level = 0;
    while (level < Math.log2(leafCount)) {
      siblings.push(part.node[level][idx ^ 1]);
      idx = idx >> 1;
      level++;
    }
    localPath = { leafIndex: targetLeafIndex, siblings };
  }
  return { startIdx: start, endIdx: end, partSize: leafCount, leafCount, root: part.root, localPath };
}
