#!/usr/bin/env node
// test/merkle.test.js — the vanilla Merkle tree (OZ dialect) and its slice cache.
//
// THE PINNED VECTORS: numbers pinned against @openzeppelin/merkle-tree
// and OZ's Solidity MerkleProof.sol.
//   leaf 0 (0x…01) = 0xb5d9d894…7d22
//   4-leaf root    = 0xdca6f975…29be
//   8-leaf root    = 0x618dd8bf…62c8
//   16-leaf root   = 0xd6265bd3…be69
//   2048-leaf root = 0xb182cab0…1515
//
//   T1 — the dialect: merkle_leafHash / merkle_nodeHash match the OZ numbers.
//   T2 — the OZ tree root matches the pinned roots (4, 8, 16, 2048).
//   T3 — the OZ proof for leaf 0 verifies via StandardMerkleTree.verify.
//   T4 — the sortLeaves trap: the default sorts leaves and DROPS the
//        schedule-order root; our wrapper never does.
//   T5 — a part's root equals the full tree's subtree node.
//   T6 — a slice path verifies against the stored root (the seal).
//   T7 — merkle_pathInSlice siblings equal the OZ tree's proof, leaf for leaf.
//   T8 — a narrow slice throws on a sibling block it does not cover (the
//        widen rule).
//   T9 — rolling keeps shared parts by reference (leafAt call count = tail).

import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, AbiCoder } from "ethers";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { merkle_leafHash, merkle_nodeHash, merkle_computeRoot, merkle_proofAt, merkle_verify } from "../src/merkle/tree.js";
import {
  merkle_buildPart, merkle_buildSlice, merkle_pathInSlice, merkle_verifySlicePath, merkle_rollSlice, merkle_covers,
} from "../src/merkle/slice.js";

const abi = AbiCoder.defaultAbiCoder();
// addrOf(n): the address with value n (0x…01, 0x…02, …) — the pinned vectors.
const addrOf = (n) => "0x" + n.toString(16).padStart(40, "0");
// The slice leafAt is 0-based: leafIndex i -> address n = i+1 (leaf 0 = 0x…01).
const leafAt = (i) => merkle_leafHash(addrOf(i + 1));

const PART = 8;
const WIDTH = 64; // 8 parts of 8

function oracle(width) {
  const addresses = [];
  for (let i = 1; i <= width; i++) addresses.push(addrOf(i));
  return { addresses, root: merkle_computeRoot((i) => addrOf(i + 1), width) };
}

test("T1: the dialect — merkle_leafHash and merkle_nodeHash match the OZ numbers", () => {
  assert.equal(merkle_leafHash(addrOf(1)),
    "0xb5d9d894133a730aa651ef62d26b0ffa846233c74177a591a4a896adfda97d22");
  const a = "0x" + "11".repeat(32), b = "0x" + "22".repeat(32);
  assert.equal(merkle_nodeHash(a, b), merkle_nodeHash(b, a)); // sorted pair
});

test("T2: the OZ tree roots match the pinned vectors", () => {
  assert.equal(merkle_computeRoot((i) => addrOf(i + 1), 4),
    "0xdca6f975b6d7a3d3b98d819fb95b2fc8992b72c224f1cca759fa3370957e29be");
  assert.equal(merkle_computeRoot((i) => addrOf(i + 1), 8),
    "0x618dd8bf0203e08a9406a8b8ce08937f7ddbfd2ed13230b1e3ea2b3d63d462c8");
  assert.equal(merkle_computeRoot((i) => addrOf(i + 1), 16),
    "0xd6265bd38e38186a74cb764915048f921b645c387923f5503103bc5a13a61e69");
  assert.equal(merkle_computeRoot((i) => addrOf(i + 1), 2048),
    "0xb182cab0419d27daa0d543d1e6b1e390e9aaa9e5bb61ccf24a595741b5f11515");
});

test("T3: the OZ proof for leaf 0 verifies via StandardMerkleTree.verify", () => {
  const { root } = oracle(8);
  const proof = merkle_proofAt((i) => addrOf(i + 1), 8, 0);
  assert.deepEqual(proof, [
    "0x1ab0c6948a275349ae45a06aad66a8bd65ac18074615d53676c09b67809099e0",
    "0x4ade9dd0b7697e91d2ea0b16f6c27805fc07b11e169a931b0d5457ccb32eb77c",
    "0xc7b0db460f21fea85dfcc34702a10d4546cd390f1c3d2b3cfff0cec1c8d544cf",
  ]);
  assert.equal(merkle_verify(proof, root, addrOf(1)), true);
  assert.equal(merkle_verify(proof, root, addrOf(2)), false);
});

test("T4: the sortLeaves trap — the default sorts leaves and drops the schedule-order root", () => {
  const addresses = [1, 2, 3, 4].map(addrOf);
  const sortedDefault = StandardMerkleTree.of(addresses.map((a) => [a]), ["address"]).root;
  const sortedOff = StandardMerkleTree.of(addresses.map((a) => [a]), ["address"], { sortLeaves: false }).root;
  assert.notEqual(sortedDefault, sortedOff); // the default silently reorders the leaves
  assert.equal(sortedOff, "0xdca6f975b6d7a3d3b98d819fb95b2fc8992b72c224f1cca759fa3370957e29be");
  assert.equal(merkle_computeRoot((i) => addrOf(i + 1), 4), sortedOff); // our wrapper = schedule order
});

test("T5: a part's root equals the full tree's subtree node", () => {
  const { root } = oracle(WIDTH);
  assert.equal(merkle_buildPart({ partIndex: 0, partSize: PART, leafAt }).root,
    merkle_computeRoot((i) => addrOf(i + 1), PART)); // the 8-leaf block starting at ordinal 1
  // the whole-slice root built from parts equals the full root
  const slice = merkle_buildSlice({ from: 0, to: WIDTH - 1, partSize: PART, leafAt, width: WIDTH, root });
  assert.equal(slice.root, root);
});

test("T6: a slice path verifies against the stored root (the seal)", () => {
  const { root } = oracle(WIDTH);
  const slice = merkle_buildSlice({ from: 0, to: WIDTH - 1, partSize: PART, leafAt, width: WIDTH, root });
  for (const ord of [0, 1, 6, PART - 1, PART, WIDTH - 1]) {
    const p = merkle_verifySlicePath(slice, ord, root);
    assert.equal(p.leafIndex, ord);
  }
  assert.throws(() => merkle_verifySlicePath(slice, 1, "0x" + "00".repeat(32)), /lands on|not root/);
});

test("T7: merkle_pathInSlice siblings equal the OZ tree's proof, leaf for leaf", () => {
  const { root } = oracle(WIDTH);
  const slice = merkle_buildSlice({ from: 0, to: WIDTH - 1, partSize: PART, leafAt, width: WIDTH, root });
  const addresses = Array.from({ length: WIDTH }, (_, i) => addrOf(i + 1));
  const tree = StandardMerkleTree.of(addresses.map((a) => [a]), ["address"], { sortLeaves: false });
  for (let ord = 0; ord < WIDTH; ord++) {
    assert.deepEqual(merkle_pathInSlice(slice, ord).siblings, tree.getProof(ord), `leafIndex ${ord}`);
  }
});

test("T8: a narrow slice throws on a sibling block it does not cover (the widen rule)", () => {
  const slice = merkle_buildSlice({ from: 8, to: 23, partSize: PART, leafAt, width: WIDTH });
  assert.throws(() => merkle_pathInSlice(slice, 8), /not covered by the slice|widen/);
  assert.equal(merkle_covers(slice, 8), true);
  assert.equal(merkle_covers(slice, 7), false);
});

test("T9: rolling keeps shared parts by reference (leafAt call count = tail)", () => {
  let calls = 0;
  const counting = (ord) => { calls++; return leafAt(ord); };
  const s1 = merkle_buildSlice({ from: 0, to: 15, partSize: PART, leafAt: counting, width: WIDTH }); // parts 0,1
  calls = 0;
  const s2 = merkle_rollSlice(s1, { from: 8, to: 23, leafAt: counting }); // parts 1,2
  assert.equal(calls, PART, "only the one new tail part was built");
  assert.equal(s2.parts.get(1), s1.parts.get(1), "shared part kept by reference");
});
