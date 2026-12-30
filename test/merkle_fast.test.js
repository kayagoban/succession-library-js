#!/usr/bin/env node
// test/merkle_fast.test.js — the intent tests for the FAST pipeline.
//
// The promise: the fast path returns exactly what the slow path returns —
// the same root, the same siblings, the same blob — with the tree not
// re-folded. The fast artifact carries the mine's part roots; the proofs
// read them and fold only the leaf's own part.
//
//   V9  — fast genesis: mineXpubFast returns the lean artifact with partSize
//         and partRoots (the mine's answers), root equal to the OZ root.
//   V10 — thin slice: serialProofFast's siblings equal serialProof's, bit
//         for bit, for every leaf tested; it derives only the target part.
//   V11 — fine split: merkle_fineSlice at split 2/4/8 equals the unsplit
//         path; clampFineSplit clamps a bad request to a legal geometry.
//   V12 — fast sign: serialSignPersonalFast produces the same blob fields
//         as serialSignPersonal (leafIndex 0-based, width, siblings).

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";

import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  xpubForLane, mineXpubFast, serialProof, serialProofFast,
  serialSignPersonal, serialSignPersonalFast,
  foldCoordinatorInThread, makeLeanArtifactFast,
  clampFineSplit,
} from "../src/index.js";
import { merkle_fineSlice, merkle_buildThinSlice, merkle_pathInSlice } from "../src/merkle/slice.js";
import { merkle_partSizeFor, merkle_partRanges } from "../src/merkle/fold.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC);
const WIDTH = 64;
const ORIGIN = 1000;
const PART = 16;
const VW = VALIDITY_WINDOW_BLOCKS;

const addressesOf = (xpub, n) => {
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const fam = stem.deriveChild(0);
  return Array.from({ length: n }, (_, i) => fam.deriveChild(ORIGIN + i * VW).address);
};

test("V9: mineXpubFast — the lean artifact carries the mine's part roots, root == OZ root", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  assert.equal(a.kind, "lean");
  assert.equal(a.width, WIDTH);
  assert.equal(a.partSize, PART);
  assert.equal(a.partRoots.length, WIDTH / PART);
  const addrs = addressesOf(XPUB, WIDTH);
  const oz = StandardMerkleTree.of(addrs.map((x) => [x]), ["address"], { sortLeaves: false });
  assert.equal(a.root, oz.root);
});

test("V10: serialProofFast equals serialProof bit-for-bit, and reads the part roots (only the leaf's part folds)", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  for (const leaf of [0, 1, 7, 15, 16, 33, WIDTH - 1]) {
    const slow = serialProof(a, leaf);
    const fast = serialProofFast(a, leaf);
    assert.deepEqual(fast.siblings, slow.siblings, `leaf ${leaf}`);
    assert.equal(fast.leafIndex, leaf);
  }
});

test("V11: merkle_fineSlice at split 2/4/8 equals the unsplit path; clampFineSplit clamps to legal geometry", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  const stem = HDNodeWallet.fromExtendedKey(XPUB);
  const { merkle_leafHash } = await import("../src/merkle/tree.js");
  const fam = stem.deriveChild(0);
  const leafAt = (i) => merkle_leafHash(fam.deriveChild(ORIGIN + i * VW).address);
  const leafIndex = 33;
  const partSize = PART;
  const slice = merkle_buildThinSlice({ from: 0, to: WIDTH - 1, partSize, leafAt, width: WIDTH, root: a.root, partRoots: a.partRoots, targetLeafIndex: leafIndex });
  const base = merkle_pathInSlice(slice, leafIndex);
  const pi = Math.floor(leafIndex / partSize);
  const subRootsOf = (split) => {
    const subSize = partSize / split;
    return Array.from({ length: split }, (_, j) => {
      let level = [];
      for (let i = pi * partSize + j * subSize; i < pi * partSize + (j + 1) * subSize; i++) level.push(leafAt(i));
      while (level.length > 1) { const n = new Array(level.length / 2); for (let k = 0; k < level.length; k += 2) n[k / 2] = merkle_nodeHash(level[k], level[k + 1]); level = n; }
      return level[0];
    });
  };
  const { merkle_nodeHash } = await import("../src/merkle/tree.js");
  for (const split of [2, 4, 8]) {
    const fp = merkle_fineSlice({ slice, leafIndex, split, subRoots: subRootsOf(split) });
    assert.deepEqual(fp.siblings, base.siblings, `split ${split}`);
  }
  assert.equal(clampFineSplit(8, 2048), 8);
  assert.equal(clampFineSplit(3, 2048), 2);
  assert.equal(clampFineSplit(4, 2), 1);
  assert.equal(clampFineSplit(1, 2048), 1);
});

test("V12: serialSignPersonalFast produces the same blob as serialSignPersonal", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  a.deployHeight = 1000;
  const leafKey = HDNodeWallet.fromPhrase(MNEMONIC, undefined, `${MESSAGE_LANE_ROOT}0/0`);
  const DEVICE = { signSerialDigest: async (path, digest) => await leafKey.signMessage(digest) };
  const provider = {
    getBlockNumber: async () => 1000,
    call: async ({ data }) => {
      const iface = new ethers.Interface(["function serialRoot() view returns (bytes32)", "function maxHeightAhead() view returns (uint64)"]);
      if (data.slice(0, 10) === iface.getFunction("serialRoot").selector) return a.root;
      return ethers.zeroPadValue("0x" + (50400).toString(16), 8);
    },
    send: async () => { throw new Error("no"); },
  };
  const cfg = { WALLET: "0x" + "11".repeat(20), provider };
  const log = () => {};
  const pc = { messageHex: Buffer.from("hi").toString("hex"), height: 1000 };
  const slow = await serialSignPersonal(pc, cfg, log, DEVICE, a, 1000, VW);
  const fast = await serialSignPersonalFast(pc, cfg, log, DEVICE, a, 1000, VW);
  assert.deepEqual(fast.blob.siblings, slow.blob.siblings);
  assert.equal(fast.blob.leafIndex, slow.blob.leafIndex);
  assert.equal(fast.blob.width, slow.blob.width);
  assert.equal(fast.encoded, slow.encoded);
});
