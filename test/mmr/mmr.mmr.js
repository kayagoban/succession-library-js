// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/mmr.test.js — the plugin-side net for Section VI of the hoard.
//
// Pins the hoard's MMR partial-proof functions against forge-generated
// fixtures from the REAL Solidity library (deps/solidity-mmr). The fixture
// file mmr-vectors.json is the verbatim output of:
//   forge script script/GenerateMMRVectors.s.sol --sig "run()" -vvv
// (see mmr-scratch/ for the scratch-pad history and the dialect analysis).
//
// A failure here means the JS dialect and the contract have drifted —
// which can only happen if someone edits Section VI without regenerating
// fixtures, or the Solidity library is swapped. Either is loud.
//
// Run: node --test script-js/test/mmr.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { ethers } from "ethers";

import {
  heightAt, getLeafIndex, getPeakIndexes, peakBagging,
  partialMountain, climbUpFromLeaf,
  getChildren, hashLeaf, hashBranch,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, "mmr-vectors.json"), "utf8"));

// THE LEAF-DATA RECIPE (pin it here so it cannot silently drift):
// fixture leaf DATA = keccak256(abi.encode(uint256 i)) — the value that
// Tree.append's internal keccak256(data) produces, i.e. the same fold the
// protocol does on each schedule serialKey.
const fixtureData = (W) =>
  Array.from({ length: W }, (_, i) =>
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [i])));

test("fixture sanity: 11 widths, widths are the ones we pinned", () => {
  assert.equal(vectors.length, 11);
  assert.deepEqual(vectors.map((v) => v.width), [1, 2, 3, 4, 5, 6, 7, 8, 11, 13, 16]);
});

test("heightAt and getLeafIndex match the contract's structure", () => {
  const v = vectors[6]; // width 7
  for (let n = 1; n <= v.width; n++) {
    // fixture numbers are decimal STRINGS (forge renders uint256 as decimal);
    // compare canonically.
    assert.equal(getLeafIndex(n).toString(), String(v.leafNodeIndexes[n - 1]), `leaf ${n}`);
  }
  assert.equal(heightAt(7n), 3, "node 7 is a height-3 summit");
});

test("peakBagging reproduces the contract root at every width", () => {
  for (const v of vectors) {
    assert.equal(peakBagging(v.width, v.peaks), v.root, `width ${v.width}`);
  }
});

test("partialMountain reproduces forge siblings at every width, every leaf", () => {
  for (const v of vectors) {
    const data = fixtureData(v.width);
    for (let n = 1; n <= v.width; n++) {
      const proof = partialMountain(data, n, v.peaks);
      assert.equal(proof.leafPosition.toString(), String(v.leaves[n - 1].node),
        `w${v.width} leaf ${n} position`);
      assert.deepEqual(proof.siblings.map(String),
        v.leaves[n - 1].siblings.map(String), `w${v.width} leaf ${n} siblings`);
    }
  }
});

test("every partial proof climbs back to the stored peak (the verify walk)", () => {
  for (const v of vectors) {
    const data = fixtureData(v.width);
    const peakIdxs = getPeakIndexes(v.width);
    for (let n = 1; n <= v.width; n++) {
      const leafPos = getLeafIndex(n);
      const pi = peakIdxs.findIndex((p) => p >= leafPos);
      const proof = partialMountain(data, n, v.peaks);
      const up = climbUpFromLeaf(n, data[n - 1], proof.siblings, v.peaks[pi]);
      assert.equal(up.node, v.peaks[pi], `w${v.width} leaf ${n} climbs to peak hash`);
      assert.equal(up.cursorIndex.toString(), peakIdxs[pi].toString(),
        `w${v.width} leaf ${n} climbs to peak position`);
    }
  }
});

test("the parent law (climbUpFromLeaf O(1) parent) equals the old linear scan — widths 8..64, every leaf", () => {
  // mmr-js 0ceafd1 replaced the linear heightAt scan with:
  //   maybeLeft = c + 2^h; parent = heightAt(maybeLeft) === h+1 ? maybeLeft : c+1
  // The claim is equivalence. Pin it against the old scan (kept here as the
  // oracle) at widths the forge vectors do not cover, and at a width with a
  // non-power-of-two mountain split (63 = 32+16+8+4+2+1) where a wrong
  // "maybeLeft" could land in the neighbouring mountain.
  for (const W of [8, 9, 15, 16, 17, 31, 32, 33, 63, 64]) {
    const data = fixtureData(W);
    for (let n = 1; n <= W; n++) {
      const proof = partialMountain(data, n, null);
      const fast = climbUpFromLeaf(n, data[n - 1], proof.siblings, null);
      // the old scan, verbatim (mmr-js 4cebbb9)
      let cursor = getLeafIndex(n);
      let node = hashLeaf(cursor, data[n - 1]);
      let height = 1;
      for (let i = 0; i < proof.siblings.length; i++) {
        let j = cursor + 1n;
        while (heightAt(j) <= height) j++;
        const [l, r] = getChildren(j);
        node = l === cursor ? hashBranch(j, node, proof.siblings[i]) : hashBranch(j, proof.siblings[i], node);
        cursor = j; height++;
      }
      assert.equal(fast.node, node, `w${W} leaf ${n}: parent-law node == scan node`);
      assert.equal(fast.cursorIndex.toString(), cursor.toString(), `w${W} leaf ${n}: parent-law position == scan position`);
    }
  }
});

test("partialMountain refuses a corrupt peak instead of emitting a doomed blob", () => {
  const data = fixtureData(5);
  const zeros = getPeakIndexes(5).map(() => ethers.ZeroHash);
  assert.throws(() => partialMountain(data, 2, zeros), /recomputed summit/,
    "right-length wrong-value peaks must be refused");
  assert.throws(() => partialMountain(data, 1, [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash]),
    /do not match schedule width/, "wrong-length peaks must be refused");
});

test("partialMountain refuses an ordinal beyond the schedule", () => {
  const data = fixtureData(1);
  assert.throws(() => partialMountain(data, 2, [ethers.ZeroHash]), /out of schedule/);
});
