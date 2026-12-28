// fold-range.js — THE WORKER'S ENGINE: fold a leaf range [startIdx, endIdx)
// into a part root (or a list of part roots), by deriving its own leaves
// (derivation-in-worker: no leaf array ever crosses a message boundary).
//
// THE VANILLA TREE (the MMR is retired): the width is 2^n (ruling 1), the
// tree is perfect. A range that is a power-of-two leaf block IS a subtree;
// its root is that block folded in fixed order. The old sub-chunk merge,
// shift arithmetic and stitchSiblings are gone — there is nothing to
// stitch: the block's own fold gives its root.
//
// foldRange({ xpub, startIdx, endIdx, subSize?, targetLeafIndex?, onProgress? })
//   -> { startIdx, endIdx, partSize, root, leafCount, localPath? }
// If targetLeafIndex is inside the range, localPath carries the sibling path
// from that leaf to the range's root (the same {siblings} shape the sign
// path consumes, but within this range — the caller stitches ranges by
// folding their roots, not by hash paths).

import { HDNodeWallet } from "ethers";
import { leafHash as merkleLeafHash } from "./merkle/tree.js";
import { buildPart, pathInSlice } from "./merkle/slice.js";

export async function foldRange({ xpub, startIdx, endIdx, subSize = 1024, targetLeafIndex = null, onProgress = null }) {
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
  const leafAt = (i) => merkleLeafHash(fam.deriveChild(i).address);

  // A range is a part of the global schedule at partSize = leafCount, starting
  // at partIndex = start / leafCount (it must be aligned).
  if (start % leafCount !== 0)
    throw new Error(`foldRange: range start ${start} is not aligned to its length ${leafCount}`);
  const partIndex = start / leafCount;
  const part = buildPart({ partIndex, partSize: leafCount, leafAt });
  onProgress?.(leafCount, leafCount);

  let localPath = null;
  if (targetLeafIndex != null) {
    const slice = {
      from: start, to: end - 1, partSize: leafCount, width: end, parts: new Map([[partIndex, part]]),
      root: null, leafAt,
    };
    // pathInSlice works on absolute leafIndex; our partIndex is relative to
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
