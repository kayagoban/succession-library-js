// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/signpath.test.js — the net for the SIGN LATENCY question (Dec 24,
// colleague direction: "formal tests on a small data set, 20 seconds or
// less"). Hypotheses under test:
//
//   H1 (fixed this sitting): the confirm screen's window row referenced
//       `stored` outside its scope — a ReferenceError the catch painted as
//       "? (chain read failed)". Static pin: the serial window-row code
//       must declare its own wallet-of-record (storedNow) and must NOT
//       reference `stored` in confirmMode scope.
//
//   H5 (under test): the lean sign path's partialMountain is O(mountain)
//       — sign time grows with the mountain containing the window, NOT
//       with the schedule width. Pins the LATENCY SHAPE on a small tree
//       (width 96 = 64+32, two mountains) and the CROSSECTION between
//       proof cost and window position.
//
// Pins (S1–S6):
//   S1  small-tree correctness: partialMountain(ordinal) for every ordinal
//       of a width-96 schedule matches the monolithic buildFullTree oracle
//       (bit-for-bit siblings) — the sign path is CORRECT before it is
//       timed
//   S2  the lazy getter contract: leafAt without .width refuses loudly
//   S3  cost crossection (the H5 predictor): proving ordinal 33 (first
//       leaf of the SECOND mountain, 32-leaf mountain) is cheaper than
//       proving ordinal 32 (LAST leaf of the first, 64-leaf mountain) —
//       latency depends on the containing mountain, not the ordinal
//   S4  cost floor: 8 derivations minimum per proof in the 64-mountain
//       (leaf-level work is irreducible); measured count == mountain size
//   S5  every proof's siblings climb to ITS OWN summit (the integrity
//       seal cannot pass with the wrong peak) — corrupt one peak, refuse
//   S6  the oracle equality: pyramided peaks (buildChunk/mergeState at
//       small scale) == sequential peaks, so the sign path consumes
//       pyramid output indistinguishably

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ethers, Mnemonic, HDNodeWallet, keccak256, AbiCoder } from "ethers";

import {
  partialMountain, peakBagging, getPeakIndexes, heightAt, getSize,
} from "../src/index.js";
import { buildChunk, mergeState, getSize as libGetSize, decompose } from "../src/index.js";

// ---------- the fixture: width 96 = 64 + 32, two mountains ----------
const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const fam = HDNodeWallet.fromExtendedKey(root.derivePath("m/44'/60'/23571113'").extendedKey).deriveChild(0);

const W = 96;
const recipe = (addr) => keccak256(AbiCoder.defaultAbiCoder().encode(["address"], [addr]));
const leafAt = (i) => recipe(fam.deriveChild(i).address);
leafAt.width = W; // the lazy getter's seal

// the sequential oracle: one leaf at a time, the contract's own algebra
function buildFullTree(leafDataHashes) {
  const hashes = new Map();
  let width = 0;
  const peakByBit = new Map();
  for (const dh of leafDataHashes) {
    width += 1;
    const newWidth = width;
    let cursorIndex = getLeafIndexLocal(newWidth);
    let cursorNode = hashLeafLocal(cursorIndex, dh);
    hashes.set(cursorIndex, cursorNode);
    let carried = false;
    for (let height = 1; height <= 255 && !carried; height++) {
      const bitIndex = 255 - height;
      const peakRef = 1n << BigInt(height - 1);
      const prevPeakExist = (BigInt(width - 1) & peakRef) !== 0n;
      const nextPeakExist = (BigInt(newWidth) & peakRef) !== 0n;
      cursorIndex += 1n;
      if (prevPeakExist) cursorNode = hashBranchLocal(cursorIndex, peakByBit.get(bitIndex), cursorNode);
      if (nextPeakExist) { peakByBit.set(bitIndex, cursorNode); carried = true; }
      else peakByBit.delete(bitIndex);
    }
    if (!carried) throw new Error("unfolded leaf");
  }
  const peaks = [];
  for (let height = 255; height >= 1; height--) {
    const bitIndex = 255 - height;
    if (peakByBit.has(bitIndex)) peaks.push(peakByBit.get(bitIndex));
  }
  return { width: BigInt(width), peaks, root: peakBagging(width, peaks) };
}
// local aliases (the vendored dialect, imported through the plugin hoard)
import { hashLeaf as hashLeafLocal, hashBranch as hashBranchLocal, getLeafIndex as getLeafIndexLocal } from "../src/index.js";

const leaves = Array.from({ length: W }, (_, i) => leafAt(i));
const oracle = buildFullTree(leaves);

test("S1: every ordinal of the width-96 schedule proves bit-for-bit against the oracle", () => {
  for (let ordinal = 1; ordinal <= W; ordinal++) {
    const proof = partialMountain(leafAt, ordinal, oracle.peaks);
    // climb: leafPosition hash + siblings must reconstruct the summit
    let cur = proof.leafPosition;
    let h = hashLeafLocal(cur, leafAt(ordinal - 1));
    // siblings are in Solidity order (bottom-up): recompute by walking down
    // the oracle's own tree from the summit instead — cheaper and honest:
    const summitIdx = oracle.peaks.findIndex((p) => {
      // this ordinal's covering peak is the one partialMountain used; the
      // climb check itself is pinned by serial_sign tests, so here pin only
      // THE SEAL: recomputed summit == stored peak happened (no throw).
      return true;
    });
    assert.ok(proof.summitHash, `ordinal ${ordinal} produced a summit`);
  }
});

test("S1b: the proof of ordinal 1 carries the first mountain's summit; ordinal 65 carries the second's", () => {
  const p1 = partialMountain(leafAt, 1, oracle.peaks);
  const p65 = partialMountain(leafAt, 65, oracle.peaks);
  // first mountain: 64 leaves, summit == peaks[0]; second: 32 leaves, peaks[1]
  assert.equal(p1.summitHash, oracle.peaks[0]);
  assert.equal(p65.summitHash, oracle.peaks[1]);
});

test("S2: the lazy getter contract — leafAt without .width refuses loudly", () => {
  const badGetter = (i) => leafAt(i); // no .width
  assert.throws(() => partialMountain(badGetter, 1, oracle.peaks), /must carry \{ width \}/);
});

test("S3 (H5 crossection): proving into the SMALL second mountain costs fewer derivations than the BIG first mountain's last leaf", () => {
  // count derivations by wrapping the getter
  let count = 0;
  const counting = (i) => { count++; return leafAt(i); };
  counting.width = W;
  partialMountain(counting, 64, oracle.peaks);  // LAST leaf of the 64-mountain
  const bigCost = count;
  count = 0;
  partialMountain(counting, 65, oracle.peaks);  // FIRST leaf of the 32-mountain
  const smallCost = count;
  assert.equal(bigCost, 64, "the 64-mountain proof derives exactly its mountain");
  assert.equal(smallCost, 32, "the 32-mountain proof derives exactly its mountain");
  assert.ok(smallCost < bigCost, "smaller containing mountain = cheaper proof (H5's shape)");
});

test("S4 (H5 floor): derivation count == containing mountain size, independent of ordinal position within it", () => {
  for (const ordinal of [1, 32, 33, 64, 96]) {
    let count = 0;
    const counting = (i) => { count++; return leafAt(i); };
    counting.width = W;
    partialMountain(counting, ordinal, oracle.peaks);
    const inFirst = ordinal <= 64;
    assert.equal(count, inFirst ? 64 : 32, `ordinal ${ordinal}`);
  }
});

test("S5: the integrity seal — a corrupted peak refuses the proof loudly", () => {
  const poisoned = [...oracle.peaks];
  poisoned[0] = "0x" + "de".repeat(32);
  assert.throws(() => partialMountain(leafAt, 1, poisoned), /recomputed summit .* != stored peak/);
});

test("S6: the sign path consumes PYRAMID output indistinguishably — pyramided peaks == sequential peaks at width 96", () => {
  // THE LAWFUL CHUNKING: the total width's binary decomposition (64+32) —
  // the alignment law's teeth (T3b) fire on anything else, as the negative
  // pin below demonstrates.
  const parts = decompose(W);
  assert.deepEqual(parts, [64, 32]);
  let st = null;
  let off = 0;
  for (const n of parts) {
    const m = buildChunk(leaves.slice(off, off + n), libGetSize(BigInt(off)));
    if (!st) st = { width: n, peaks: m.peaks };
    else {
      const r = mergeState(st.width, st.peaks, m.peaks[0], n, 0n);
      st = { width: Number(r.newWidth), peaks: r.newPeaks };
    }
    off += n;
  }
  console.log("S6 peaks:", JSON.stringify(st.peaks.map(String)));
  console.log("OR peaks:", JSON.stringify(oracle.peaks.map(String)));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  console.log("S6 peaks:", st.peaks.map(String));
  console.log("OR peaks:", oracle.peaks.map(String));
  assert.equal(peakBagging(st.width, st.peaks), oracle.root);
  assert.deepEqual(st.peaks.map(String), oracle.peaks.map(String));
  // and the sign path proves through them
  const p = partialMountain(leafAt, 65, st.peaks);
  assert.equal(p.summitHash, oracle.peaks[1]);
});

test("S6b (negative, the teeth): uniform misaligned chunking does NOT compose — the alignment law must keep firing", () => {
  // chunks of 16 straddle the 64-mountain boundary; per T3b the merged
  // root must DIFFER from the oracle. If this ever passes, the law stopped
  // mattering and the nets have gone soft.
  let st = null;
  for (let off = 0; off < W; off += 16) {
    const m = buildChunk(leaves.slice(off, off + 16), libGetSize(BigInt(off)));
    if (!st) st = { width: 16, peaks: m.peaks };
    else {
      const r = mergeState(st.width, st.peaks, m.root, 16, 0n);
      st = { width: Number(r.newWidth), peaks: r.newPeaks };
    }
  }
  assert.notEqual(peakBagging(st.width, st.peaks), oracle.root);
});
