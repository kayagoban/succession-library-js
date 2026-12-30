// test/merkle_cache.test.js — the intent tests for the PHONE CACHE.
//
// The promise (the C-law, carried from the MMR era's C1–C11): the cached
// path is EXACTLY the path the on-demand proof builders produce — the slice
// is derived data, never a second opinion. Plus the rolling law: a roll
// keeps shared live parts by reference (leafAt sees only the NEW parts) and
// rebuilds the dropped ones. Plus the phone convenience law: the builder
// takes what a phone app has (the artifact, a window range) and returns
// what it can store (plain JSON, no Maps, no closures).
//
// GEOMETRY (the fixture): width 64 leaves, partSize 16 → 4 parts; the
// validity window is 4 blocks, so window w ↔ leafIndex w and PART covers
// windows 0–15. A cache proves only leaves whose part is a live grid —
// the stand-in parts (roots only) serve the upper path.
//
//   C1 — buildSliceForWindows returns a slice whose live grids cover
//        exactly the parts the named windows live in; the rest are
//        roots-only stand-ins.
//   C2 — the cached path equals serialProofFast's path, bit for bit (the
//        whole law in one assertion), for every leaf INSIDE the cache.
//   C3 — the seal: merkle_verifySlicePath lands on the artifact's root.
//   C4 — round-trip: serialize → JSON.parse → deserialize yields a slice
//        whose paths are identical (plain objects all the way through).
//   C5 — roll: a new range keeps the shared live parts BY REFERENCE
//        (leafAt call count grows only by the new part's leaves).
//   C6 — guard rails: windows outside the schedule throw; a bad range
//        throws; a slice without a root refuses to seal.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet } from "ethers";

import {
  xpubForLane, mineXpubFast, serialProofFast,
} from "../src/index.js";
import {
  buildSliceForWindows, serializeSlice, deserializeSlice, rollSliceForWindows,
} from "../src/merkle/cache.js";
import {
  merkle_pathInSlice, merkle_verifySlicePath, merkle_climb as merkle_climbRoot,
} from "../src/merkle/slice.js";
import { merkle_leafHash } from "../src/merkle/tree.js";
import { leanLeafHashAt } from "../src/artifact.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "22".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC);
const WIDTH = 64;
const PART = 16;
const VW = 4; // windows per part = PART / VW
const ORIGIN = 1000; // the schedule begins here; leaf i = ORIGIN + i*VW

async function fixture() {
  return await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
}

// the leaf ADDRESS of index i from the artifact's stem xpub
function a2address(a, i) {
  const stem = HDNodeWallet.fromExtendedKey(a.stemXpub);
  return stem.deriveChild(0).deriveChild(ORIGIN + i * VW).address;
}

const livePartsOf = (s) => [...s.parts.values()].filter((p) => p.node).map((p) => p.partIndex);

test("C1: buildSliceForWindows covers exactly the named window range", async () => {
  const a = await fixture();
  // windows 8..11 are leafIndices 8..11, all inside part 0 (PART=16)
  const s = buildSliceForWindows({ artifact: a, fromWindow: 8, toWindow: 11 });
  assert.equal(s.partSize, PART);
  assert.equal(s.fromWindow, 8);
  assert.equal(s.toWindow, 11);
  // full-span shape: live grids for the range's parts, roots for the rest
  assert.deepEqual(livePartsOf(s), [0]);
  assert.equal(s.parts.size, WIDTH / PART); // stand-ins for the whole tree
  assert.equal(s.root, a.root);             // the authority rides along
});

test("C2: the cached path equals serialProofFast's path bit for bit", async () => {
  const a = await fixture();
  const s = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 15 });
  for (const leaf of [0, 1, 7, 15]) { // all inside part 0, the cache's live grid
    const cached = merkle_pathInSlice(s, leaf);
    const onDemand = serialProofFast(a, leaf);
    assert.deepEqual(cached.siblings, onDemand.siblings, `leaf ${leaf}`);
    // the leaf data hash: the cache computed it with the same leanLeafHashAt
    const expect = merkle_leafHash(a2address(a, leaf));
    assert.equal(cached.leafDataHash, expect, `leaf ${leaf} data hash`);
  }
});

test("C3: the seal — every cached path lands on the artifact's root", async () => {
  const a = await fixture();
  const s = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 15 });
  for (const leaf of [0, 7, 15]) merkle_verifySlicePath(s, leaf, a.root);
});

test("C4: serialize → deserialize round-trips through plain JSON", async () => {
  const a = await fixture();
  const s = buildSliceForWindows({ artifact: a, fromWindow: 4, toWindow: 7 });
  const json = serializeSlice(s);
  // the whole point for chrome.storage / localStorage: it is a string
  assert.equal(typeof json, "string");
  const revived = deserializeSlice(JSON.parse(json));
  for (const leaf of [4, 5, 7]) {
    assert.deepEqual(
      merkle_pathInSlice(revived, leaf).siblings,
      merkle_pathInSlice(s, leaf).siblings,
      `leaf ${leaf}`);
  }
});

test("C5: roll keeps shared parts by reference and builds only the new tail", async () => {
  const a = await fixture();
  // cache windows 0..15 (part 0 live), roll to windows 0..19 (parts 0+1)
  const s = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 15 });
  const partBefore = s.parts.get(0);
  // count leaf derivations: the roll must NOT re-derive part 0
  let derived = 0;
  const leafAt = leanLeafHashAt(a);
  const counting = (i) => { derived++; return leafAt(i); };
  const rolled = rollSliceForWindows({ slice: s, artifact: a, fromWindow: 0, toWindow: 19, leafAt: counting });
  assert.strictEqual(rolled.parts.get(0), partBefore); // by reference
  assert.equal(derived, PART);                          // only part 1's leaves
  assert.equal(rolled.toWindow, 19);
  assert.deepEqual(livePartsOf(rolled), [0, 1]);
  // and it still proves (leaf 20 lives in the newly built part 1)
  const p = merkle_pathInSlice(rolled, 20);
  assert.equal(merkle_climbRoot(p.leafDataHash, p.siblings), a.root);
});

test("C6: guard rails — out-of-range windows throw; a rootless slice refuses to seal", async () => {
  const a = await fixture();
  // window 64 and beyond are outside a 64-window schedule
  assert.throws(() => buildSliceForWindows({ artifact: a, fromWindow: 60, toWindow: 64 }));
  assert.throws(() => buildSliceForWindows({ artifact: a, fromWindow: 2, toWindow: 1 }));
  // a caller may pass root:null and seal later; sealing against null throws
  const raw = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 3, root: null });
  assert.equal(raw.root, null);
  assert.throws(() => merkle_verifySlicePath(raw, 0, null));
});


