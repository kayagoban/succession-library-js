#!/usr/bin/env node
// test/merkle_wallet.test.js — the wallet leaf: position-bound, single keccak.
//
// The wallet's leaf differs from the schedule leaf in two ways and both are
// pinned here against Solidity-computed vectors (SerialWallet.lock):
//   leaf hash  = keccak256( concat( keccak256(abi.encode(address)), uint32(index) ) )
//                — SINGLE keccak of the address; the schedule leaf is a double.
//                — the index is 4 bytes (Solidity abi.encodePacked of a uint32).
//   proof      — the same fold and node hash; the index makes the proof say
//                "this position", not "somewhere in the tree".
//
//   W1 — the leaf matches the Solidity vector.
//   W2 — the tree root is stable and the proof verifies at the right index.
//   W3 — the wrong index does NOT verify (the binding).
//   W4 — the schedule leaf is unaffected (default still the double keccak).

import { test } from "node:test";
import assert from "node:assert/strict";
import { merkle_walletLeafHash, merkle_leafHash, merkle_computeRoot, merkle_proofAt, merkle_verify } from "../src/merkle/tree.js";

const addrOf = (n) => "0x" + n.toString(16).padStart(40, "0");

test("W1: the wallet leaf matches the Solidity vector", () => {
  // SerialWallet.lock: keccak256(abi.encodePacked(keccak256(abi.encode(addr)), uint32(i)))
  // addr 0x…01 at index 3
  assert.equal(merkle_walletLeafHash(addrOf(1), 3),
    "0xfb53c58a3e7eaaa25781b4da9c4aacef32621297bb0135a724384e0e360302c3");
  // it is NOT the schedule leaf: the schedule leaf is the double keccak
  assert.equal(merkle_leafHash(addrOf(1)),
    "0xb5d9d894133a730aa651ef62d26b0ffa846233c74177a591a4a896adfda97d22");
});

test("W2: the wallet tree root and proof verify at the right index", () => {
  const leafAt = (i) => addrOf(i + 1);
  const leaf = merkle_walletLeafHash;
  const root = merkle_computeRoot(leafAt, 8, leaf);
  const proof = merkle_proofAt(leafAt, 8, 3, leaf);
  assert.equal(proof.length, 3);
  assert.equal(merkle_verify(proof, root, addrOf(4), leaf, 3), true);
});

test("W3: the wrong index does not verify", () => {
  const leafAt = (i) => addrOf(i + 1);
  const leaf = merkle_walletLeafHash;
  const root = merkle_computeRoot(leafAt, 8, leaf);
  const proof = merkle_proofAt(leafAt, 8, 3, leaf);
  assert.equal(merkle_verify(proof, root, addrOf(4), leaf, 2), false);
  assert.equal(merkle_verify(proof, root, addrOf(4), leaf, 4), false);
});

test("W4: the schedule tree is unchanged", () => {
  assert.equal(merkle_computeRoot((i) => addrOf(i + 1), 4),
    "0xdca6f975b6d7a3d3b98d819fb95b2fc8992b72c224f1cca759fa3370957e29be");
});
