#!/usr/bin/env node
// test/merkle_wallettree.test.js — the wallet's committed key list, folded.
//
// The family lane is m/44'/60'/235711'/<blockOrigin>'/<index>: blockOrigin is
// the deploy block, so two wallets from one seed get different families.
// The leaf is the position-bound wallet leaf (merkle_walletLeafHash); the
// fold is the schedule's (fixed order, sorted pair, power-of-two width).
//
//   T1 — the stem xpub differs per blockOrigin (the collision-breaker).
//   T2 — walletFoldSMP agrees with the direct fold.
//   T3 — the first key is index 0 of the family.

import { test } from "node:test";
import assert from "node:assert/strict";
import { HDNodeWallet, Mnemonic } from "ethers";
import { merkle_walletLeafHash } from "../src/merkle/tree.js";
import { merkle_foldPartRoots } from "../src/merkle/fold.js";
import { walletStemXpub, walletFoldPart, walletFirstKey } from "../src/merkle/wallettree.js";

const MNEMONIC = "test test test test test test test test test test test junk";

test("T1: the family xpub differs per blockOrigin", () => {
  const a = walletStemXpub(MNEMONIC, 100);
  const b = walletStemXpub(MNEMONIC, 200);
  assert.notEqual(a, b);
  assert.match(a, /^(xpub|tpub)/);
});

test("T2: the part fold equals the direct fold of the wallet leaves", () => {
  const stem = walletStemXpub(MNEMONIC, 42);
  const fam = HDNodeWallet.fromExtendedKey(stem);
  const direct = [];
  for (let i = 0; i < 4; i++) direct.push(merkle_walletLeafHash(fam.deriveChild(i).address, i));
  assert.equal(walletFoldPart({ stemXpub: stem, from: 0, to: 4 }), merkle_foldPartRoots(direct));
});

test("T3: the first key is index 0 of the family", () => {
  const stem = walletStemXpub(MNEMONIC, 42);
  const fam = HDNodeWallet.fromExtendedKey(stem);
  assert.equal(walletFirstKey(stem), fam.deriveChild(0).address);
});

import { walletProofAt } from "../src/merkle/wallettree.js";
import { merkle_verify } from "../src/merkle/tree.js";
import { merkle_foldPartRoots as fold } from "../src/merkle/fold.js";

test("T4: walletProofAt verifies against the fold and rejects the wrong index", async () => {
  const stem = walletStemXpub(MNEMONIC, 42);
  const width = 16, partLeaves = 4;
  const fam = HDNodeWallet.fromExtendedKey(stem);
  // fold the whole tree via the part path the wallet tree uses
  const partRoots = [];
  for (let p = 0; p < width / partLeaves; p++) {
    const hs = [];
    for (let i = p * partLeaves; i < (p + 1) * partLeaves; i++) hs.push(merkle_walletLeafHash(fam.deriveChild(i).address, i));
    partRoots.push(fold(hs));
  }
  const root = fold(partRoots);
  const p = walletProofAt({ stemXpub: stem, width, leafIndex: 5, partLeaves, partRoots, root });
  const addr = fam.deriveChild(5).address;
  assert.equal(merkle_verify(p.siblings, root, addr, merkle_walletLeafHash, 5), true);
  assert.equal(merkle_verify(p.siblings, root, addr, merkle_walletLeafHash, 6), false);
});
