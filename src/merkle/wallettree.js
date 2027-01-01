// merkle/wallettree.js — the wallet's committed key list, folded.
//
// The wallet's keys live in one family lane: m/44'/60'/235711'/<blockOrigin>'/<index>.
// blockOrigin is the block height read at deployment, so two wallets from one
// seed get different families. The leaf binds the position too:
//
//   leaf = keccak256(concat(keccak256(abi.encode(address)), uint32(index)))
//
// — the formula SerialWallet.lock builds (merkle_walletLeafHash). The fold is
// the schedule's: fixed-order, sorted-pair node hash, power-of-two width.
//
// Derivation is in-worker: an xpub at the family stem (m/44'/60'/235711'/blockOrigin')
// is all a worker needs; the leaves never cross a boundary as an array.

import { HDNodeWallet, Mnemonic } from "ethers";
import { merkle_walletLeafHash } from "./tree.js";
import { merkle_foldPartRoots, merkle_partSizeFor } from "./fold.js";
import { merkle_buildPart, merkle_pathInSlice, merkle_climb } from "./slice.js";

/// The wallet lane root for a deploy block: the family segment is hardened.
export function walletLaneRoot(blockOrigin) {
  return `m/44'/60'/235711'/${Number(blockOrigin)}'/`;
}

/// The xpub at the family stem (the hardened segment is where the export stops).
export function walletStemXpub(mnemonic, blockOrigin) {
  const seed = Mnemonic.fromPhrase(mnemonic).computeSeed();
  const node = HDNodeWallet.fromSeed(seed).derivePath(`m/44'/60'/235711'/${Number(blockOrigin)}'`);
  return node.neuter().extendedKey;
}

/// Fold one aligned part of the wallet tree: derive leaves [from, to) from the
/// family xpub and fold them to the part root. Derivation-in-worker.
export function walletFoldPart({ stemXpub, from, to }) {
  const fam = HDNodeWallet.fromExtendedKey(stemXpub);
  const leafAt = (index) => merkle_walletLeafHash(fam.deriveChild(index).address, index);
  const hashes = [];
  for (let i = from; i < to; i++) hashes.push(leafAt(i));
  return merkle_foldPartRoots(hashes);
}

/// SMP fold of the whole wallet list: the same fan the schedule mine uses.
/// opts: { stemXpub, width, partLeaves?, cap?, spawn, onSummit? }
/// The worker protocol: in { id, stemXpub, from, to } out { id, ok, root }.
export async function walletFoldSMP(opts) {
  const { stemXpub, spawn } = opts;
  const width = Number(opts.width);
  if (!Number.isFinite(width) || width < 1) throw new Error("walletFoldSMP: width must be >= 1");
  if ((width & (width - 1)) !== 0)
    throw new Error(`walletFoldSMP: width ${width} must be a power of two`);
  if (!stemXpub || typeof stemXpub !== "string")
    throw new Error("walletFoldSMP: stemXpub required");
  const partSize = merkle_partSizeFor(width, opts.partLeaves ?? 2048);
  const parts = width / partSize;
  const cap = Math.max(1, Math.min(opts.cap ?? 8, parts));
  const onSummit = opts.onSummit ?? null;

  const roots = new Array(parts);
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
      w.onerror = (e) => reject(new Error("wallet-worker error: " + (e.message || e)));
      w.postMessage({ id: i, stemXpub, from: i * partSize, to: (i + 1) * partSize });
    });

  const work = async (w) => {
    for (;;) {
      if (next >= parts) return;
      const i = next++;
      const answer = await ask(w, i);
      if (!answer.ok) throw new Error(`wallet part ${i} failed: ${answer.error}`);
      roots[i] = answer.root;
      onSummit?.(partSize);
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  const pool = [];
  for (let i = 0; i < cap; i++) pool.push(await spawn());
  try {
    await Promise.all(pool.map(work));
  } finally {
    for (const w of pool) w.terminate?.();
  }
  if (roots.some((r) => !r)) throw new Error("walletFoldSMP: a part never answered");
  const root = merkle_foldPartRoots(roots);
  return { root, width, partSize, partRoots: roots };
}

/// The wallet key at position `index` of a derived family.
export function walletEntryAddress(stemXpub, index) {
  const fam = HDNodeWallet.fromExtendedKey(stemXpub);
  return fam.deriveChild(Number(index)).address;
}

/// The first wallet key at a derived family: index 0 of the committed list.
export function walletFirstKey(stemXpub) {
  const fam = HDNodeWallet.fromExtendedKey(stemXpub);
  return fam.deriveChild(0).address;
}

/// The sibling proof for the wallet key at `leafIndex` against the committed
/// root. Bottom-up bytes32 siblings, the shape SerialWallet.lock feeds to
/// MerkleProof.verify. The leaf's own part is folded here; the part-level
/// siblings come from the stored partRoots (the walletTree record), so no
/// other part is rebuilt. leafAt is derived from stemXpub — the only input.
/// Returns { leafIndex, leafDataHash, siblings }.
export function walletProofAt({ stemXpub, width, leafIndex, partLeaves = 2048, partRoots, root }) {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= width)
    throw new Error(`walletProofAt: leafIndex ${leafIndex} outside width ${width}`);
  const partSize = merkle_partSizeFor(width, partLeaves);
  const parts = width / partSize;
  if (!Array.isArray(partRoots) || partRoots.length !== parts)
    throw new Error(`walletProofAt: partRoots length ${partRoots?.length} does not match ${parts} parts`);
  const fam = HDNodeWallet.fromExtendedKey(stemXpub);
  const leafAt = (i) => merkle_walletLeafHash(fam.deriveChild(i).address, i);
  const pi = Math.floor(leafIndex / partSize);
  const part = merkle_buildPart({ partIndex: pi, partSize, leafAt });
  const partsMap = new Map();
  for (let i = 0; i < parts; i++) {
    partsMap.set(i, i === pi ? part : { partIndex: i, partSize, node: null, root: partRoots[i] });
  }
  const slice = { from: 0, to: width - 1, partSize, width, parts: partsMap, root: root ?? null, leafAt };
  const p = merkle_pathInSlice(slice, leafIndex);
  if (root) {
    const up = merkle_climb(p.leafDataHash, p.siblings);
    if (up.toLowerCase() !== String(root).toLowerCase())
      throw new Error(`walletProofAt: path lands on ${up}, not root ${root}`);
  }
  return p;
}
