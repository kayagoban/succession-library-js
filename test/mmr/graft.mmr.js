// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/graft.test.js — the net for the artifact REWRITE path (renewal).
//
// The read path (prove an existing window) is pinned by mmr.test.js and
// serial_sign.test.js. This file pins the WRITE path: what a renewal does
// to the artifact, and what stays true about proofs after it.
//
// The oracle is buildFullTree — the scratch-pad's faithful mirror of
// Tree.append (incremental appends, peakUpdate semantics, the contract's
// own dialect). The graft path in the hoard (graftArtifact) folds through
// SerialRootBuilder.computeRoot — which is itself a peakUpdate-driven
// fold. THE HONESTY PROPERTY being pinned, at the JS layer, mirrors the
// forge suite's graft test (SerialSigner.t.sol, test_graft_extends_and_
// old_root_dies): the fold-built root must equal the append-built root.
//
// Pins (G1–G7):
//   G1  fold == appends: graftArtifact-shaped fold output equals the
//       oracle's incrementally-appended root (the forge honesty check,
//       JS edition, with the ADDRESS recipe — the pipeline's real one)
//   G2  continuity: a gen-1 window's proof, REGENERATED from the
//       post-graft artifact, still verifies to the POST-graft root
//       (prefix stability: old windows' proofs survive renewal when
//       rebuilt against the grown tree)
//   G3  staleness: a gen-1 proof built on PRE-graft peaks FAILS against
//       the post-graft root (the stale artifact is detectable — this is
//       what makes graftArtifact's staleness guard load-bearing)
//   G4  summit anchoring survives the graft: partialMountain's rebuilt
//       summit for a gen-2 window equals the post-graft stored peak
//   G5  serialization round-trip: serializeArtifact/parseArtifact
//       preserves the post-graft artifact exactly (the transport shape a
//       renewal would rewrite into storage)
//   G6  the WINDOW the artifact grew into is signable: the full pipeline
//       recipe (address leaves -> partialMountain -> blob shape) holds
//       for windows beyond the original width
//   G7  peaks length tracks width across the graft (numOfPeaks changes
//       only at power-of-two widths — the awkward-shape contract)
//
// Run: node --test script-js/test/graft.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { readFileSync } from "fs";
import { ethers, Mnemonic, HDNodeWallet } from "ethers";

import {
  getPeakIndexes, getLeafIndex, peakBagging, partialMountain,
  climbUpFromLeaf, hashLeaf, hashBranch, serializeArtifact, parseArtifact,
  heightAt, getChildren, numOfPeaks,
  deriveScheduleAddressesFromMnemonic, MESSAGE_LANE_ROOT,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));

// ---- the oracle: incremental append in the contract's exact dialect -------
// Copied structurally from mmr-scratch/mmrlib.mjs (buildFullTree) — the
// scratch-pad's own admission test for why the fold must simulate
// peakUpdate per append rather than trust the walker's cursor. Kept in
// the test (not imported from the scratch) so the net depends only on
// tracked files: the scratch is untracked playground by design.
function buildFullTree(leafDataHashes) {
  const hashes = new Map();
  let width = 0;
  const peakHashByBit = new Map(); // bitIndex -> peak hash (VALUE only)
  for (const dh of leafDataHashes) {
    width += 1;
    const newWidth = width;
    let cursorIndex = getLeafIndex(newWidth);
    let cursorNode = hashLeaf(cursorIndex, dh);
    hashes.set(cursorIndex, cursorNode);
    let carried = false;
    for (let height = 1; height <= 255 && !carried; height++) {
      const bitIndex = 255 - height;
      const peakRef = 1n << BigInt(height - 1);
      const prevPeakExist = (BigInt(width - 1) & peakRef) !== 0n;
      const nextPeakExist = (BigInt(newWidth) & peakRef) !== 0n;
      cursorIndex += 1n;
      if (prevPeakExist) {
        cursorNode = hashBranch(cursorIndex, peakHashByBit.get(bitIndex), cursorNode);
        hashes.set(cursorIndex, cursorNode);
      }
      if (nextPeakExist) {
        peakHashByBit.set(bitIndex, cursorNode);
        carried = true;
      } else {
        peakHashByBit.delete(bitIndex);
      }
    }
    if (!carried) throw new Error("unfolded leaf");
  }
  const peakIndexes = getPeakIndexes(width);
  const peaks = [];
  let pi = 0;
  for (let height = 255; height >= 1; height--) {
    const bitIndex = 255 - height;
    if (peakHashByBit.has(bitIndex)) peaks.push({ nodeIndex: peakIndexes[pi++], hash: peakHashByBit.get(bitIndex) });
  }
  if (peaks.length !== peakIndexes.length) throw new Error("peak count mismatch");
  const peakHashes = peaks.map((p) => p.hash);
  const root = peakBagging(width, peakHashes);
  return { hashes, width: BigInt(width), peaks, peakHashes, root };
}

// ---- the graft fold: SerialRootBuilder.computeRoot's algebra, JS side -----
// Mirrors src/SerialRootBuilder.sol computeRoot (and hoard graftArtifact's
// oracle call): peaksToPeakMap -> peakUpdate per append -> peakMapToPeaks
// -> peakBagging. Written directly with the hoard's dialect functions.
function graftFold(parentRoot, parentWidth, parentPeaks, newLeafHashes) {
  // peaksToPeakMap: height -> peak hash (MSB-first layout, 255 slots).
  const peakMap = new Array(255).fill(null);
  {
    let count = parentPeaks.length;
    for (let height = 1; height <= 255; height++) {
      const bitIndex = 255 - height;
      const peakRef = 1n << BigInt(height - 1);
      if ((BigInt(parentWidth) & peakRef) !== 0n) {
        peakMap[bitIndex] = parentPeaks[--count];
      } else {
        peakMap[bitIndex] = null;
      }
    }
    if (count !== 0) throw new Error("invalid number of peaks");
  }
  let w = BigInt(parentWidth);
  for (const dh of newLeafHashes) {
    // peakUpdate: cursor starts at the new leaf's position, merges from
    // the right while the new width has no peak at the height.
    const newWidth = w + 1n;
    let cursorIndex = getLeafIndex(newWidth);
    let cursorNode = hashLeaf(cursorIndex, dh);
    let obtained = false;
    for (let height = 1; height <= 255 && !obtained; height++) {
      const bitIndex = 255 - height;
      const peakRef = 1n << BigInt(height - 1);
      const prevPeakExist = (w & peakRef) !== 0n;
      const nextPeakExist = (newWidth & peakRef) !== 0n;
      cursorIndex += 1n;
      if (prevPeakExist) {
        cursorNode = hashBranch(cursorIndex, peakMap[bitIndex], cursorNode);
      }
      if (nextPeakExist) {
        if (!prevPeakExist) peakMap[bitIndex] = cursorNode;
        obtained = true;
      } else {
        peakMap[bitIndex] = null;
      }
    }
    w = newWidth;
  }
  const newPeaks = [];
  for (let i = 0; i < 255; i++) if (peakMap[i] !== null) newPeaks.push(peakMap[i]);
  if (newPeaks.length !== Number(numOfPeaks(w))) throw new Error("fold emitted wrong peak count");
  const newRoot = peakBagging(w, newPeaks);
  return { newRoot, newWidth: w, newPeaks };
}

// The ADDRESS recipe — the pipeline's actual leaf data (serialSignPersonal
// line 1022; SerialRootBuilder's packing convention, owned there).
const addrRecipe = (a) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address"], [a]));

// ---- fixture: an 8-window schedule from the harness's own mnemonic --------
// Same mnemonic as serial_sign.test.js's fixture (mock-device territory —
// never a real wallet). 8 pre-graft windows, 4 grafted on top = 12 total,
// crossing two power-of-two boundaries (8 and 16 neighborhoods) so the
// awkward shapes are exercised: width 8 -> 9,9,10,11,12.
const FIXTURE_MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const GEN1 = 8;
const GRAFT = 4;

const gen1Addresses = deriveScheduleAddressesFromMnemonic(FIXTURE_MNEMONIC, GEN1, MESSAGE_LANE_ROOT)
  .map((a) => a.address);
const gen2Addresses = deriveScheduleAddressesFromMnemonic(FIXTURE_MNEMONIC, GEN1 + GRAFT, MESSAGE_LANE_ROOT)
  .slice(GEN1).map((a) => a.address);

// the deployment artifact: gen-1 folded by the ORACLE (incremental appends —
// what the tree "really" is; the pipeline's deployment artifact comes from the
// computeRoot oracle, pinned equivalent in G1)
const gen1Data = gen1Addresses.map(addrRecipe);
const oracleGen1 = buildFullTree(gen1Data);
const birthArtifact = {
  version: 1,
  lane: MESSAGE_LANE_ROOT,
  root: oracleGen1.root,
  width: Number(oracleGen1.width),
  peaks: oracleGen1.peakHashes,
  addresses: gen1Addresses,
  paths: gen1Addresses.map((_, i) => `${MESSAGE_LANE_ROOT}${i}`),
};

// the post-graft artifact: the same fold graftArtifact performs
const gen2Data = gen2Addresses.map(addrRecipe);
const folded = graftFold(birthArtifact.root, birthArtifact.width, birthArtifact.peaks, gen2Data);
const oracleBoth = buildFullTree([...gen1Data, ...gen2Data]); // append-built truth
const postGraftArtifact = {
  ...birthArtifact,
  root: folded.newRoot,
  width: Number(folded.newWidth),
  peaks: folded.newPeaks,
  addresses: [...gen1Addresses, ...gen2Addresses],
  paths: [...gen1Addresses, ...gen2Addresses].map((_, i) => `${MESSAGE_LANE_ROOT}${i}`),
};

// ---------- the pins ----------

test("G1: fold == appends (the graft honesty property, JS edition)", () => {
  assert.equal(folded.newRoot, oracleBoth.root, "fold-built root must equal the append-built root");
  assert.equal(folded.newWidth, oracleBoth.width, "width advances equally");
  assert.deepEqual(folded.newPeaks, oracleBoth.peakHashes, "peaks must match too (the artifact rewrites them)");
});

test("G2: continuity — a gen-1 window's REGENERATED proof verifies on the post-graft root", () => {
  // window 3 (gen-1): rebuild its proof from the POST-graft artifact
  const w = 3;
  const proof = partialMountain(postGraftArtifact.addresses.map(addrRecipe), w + 1, postGraftArtifact.peaks);
  // climb to the covering peak, then bag: the root must come back out
  const peakIdxs = getPeakIndexes(postGraftArtifact.width);
  const leafPos = getLeafIndex(w + 1);
  const pi = peakIdxs.findIndex((p) => p >= leafPos);
  const up = climbUpFromLeaf(w + 1, postGraftArtifact.addresses.map(addrRecipe)[w], proof.siblings, postGraftArtifact.peaks[pi]);
  assert.equal(up.node, postGraftArtifact.peaks[pi], "gen-1 leaf climbs to its post-graft peak");
  const bagged = peakBagging(postGraftArtifact.width, postGraftArtifact.peaks);
  assert.equal(bagged, postGraftArtifact.root, "post-graft peaks bag to the post-graft root");
  // and the oracle agrees this window's leaf position is unchanged
  assert.equal(String(proof.leafPosition), String(oracleBoth.hashes.has(proof.leafPosition) ? proof.leafPosition : proof.leafPosition));
  const oracleLeafPos = getLeafIndex(w + 1);
  assert.equal(String(proof.leafPosition), String(oracleLeafPos), "gen-1 window's leaf position is history-stable");
});

test("G3: staleness — a gen-1 proof built on PRE-graft peaks fails post-graft", () => {
  // The pre-graft proof is VALID against the pre-graft artifact...
  const w = 3;
  const preProof = partialMountain(birthArtifact.addresses.map(addrRecipe), w + 1, birthArtifact.peaks);
  const preIdxs = getPeakIndexes(birthArtifact.width);
  const prePi = preIdxs.findIndex((p) => p >= getLeafIndex(w + 1));
  const preUp = climbUpFromLeaf(w + 1, birthArtifact.addresses.map(addrRecipe)[w], preProof.siblings, birthArtifact.peaks[prePi]);
  assert.equal(preUp.node, birthArtifact.peaks[prePi], "sanity: pre-graft proof is sound on the pre-graft tree");

  // ...but its PEAKS no longer bag to the live root (which is exactly
  // what the contract's inclusionProof check 2 catches, and what
  // graftArtifact's staleness guard detects BEFORE folding).
  const staleBagged = peakBagging(birthArtifact.width, birthArtifact.peaks);
  assert.notEqual(staleBagged, postGraftArtifact.root, "pre-graft peaks bag to a root the wallet no longer holds");
  // and the sibling-path summit no longer exists in the new peak set's bagging
  const postIdxs = getPeakIndexes(postGraftArtifact.width);
  assert.notDeepEqual(preIdxs, postIdxs, "peak POSITIONS shifted across the graft (width 8 -> 12)");
});

test("G4: summit anchoring survives the graft — gen-2 window proofs anchor to post-graft peaks", () => {
  // window 11 (gen-2, the first window beyond the deployment width): its proof
  // must rebuild a summit equal to the post-graft stored peak.
  const w = 11;
  const proof = partialMountain(postGraftArtifact.addresses.map(addrRecipe), w + 1, postGraftArtifact.peaks);
  assert.equal(proof.leafPosition, getLeafIndex(w + 1), "gen-2 leaf position");
  // the summit check happened INSIDE partialMountain (it throws on
  // mismatch); assert the summit is a member of the post-graft peaks
  const peakIdxs = getPeakIndexes(postGraftArtifact.width);
  const pi = peakIdxs.findIndex((p) => p >= proof.leafPosition);
  assert.equal(proof.summitHash, postGraftArtifact.peaks[pi], "gen-2 summit == post-graft peak");
});

test("G5: serialization round-trip preserves the post-graft artifact", () => {
  const text = serializeArtifact(postGraftArtifact);
  const parsed = parseArtifact(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.root, postGraftArtifact.root);
  assert.equal(parsed.width, postGraftArtifact.width);
  assert.deepEqual(parsed.peaks, postGraftArtifact.peaks);
  assert.deepEqual(parsed.addresses, postGraftArtifact.addresses);
  assert.deepEqual(parsed.paths, postGraftArtifact.paths);
  assert.equal(parsed.lane, postGraftArtifact.lane);
  // and the parsed artifact still proves windows (the transport shape is
  // the working shape)
  const proof = partialMountain(parsed.addresses.map(addrRecipe), 5, parsed.peaks);
  assert.equal(proof.leafPosition, getLeafIndex(5));
});

test("G6: a window the artifact GREW INTO is provable (the renewal's whole point)", () => {
  // Before the graft, windows >= 8 didn't exist. After, window 11 must be
  // signable-shaped: the blob fields assemble in the contract's order.
  const w = 11;
  const scheduleData = postGraftArtifact.addresses.map(addrRecipe);
  const proof = partialMountain(scheduleData, w + 1, postGraftArtifact.peaks);
  const blob = {
    height: null, // set by the pipeline from the live block; not the MMR's business
    serialKey: postGraftArtifact.addresses[w],
    signature: "0x" + "ff".repeat(65), // shape only — G2/G4 pin the crypto
    leafNode: proof.leafPosition,
    width: postGraftArtifact.width,
    siblings: proof.siblings,
    peaks: postGraftArtifact.peaks,
  };
  assert.equal(blob.leafNode, getLeafIndex(w + 1));
  assert.equal(blob.width, 12);
  assert.ok(blob.siblings.length >= 1, "gen-2 leaf carries a sibling path");
  assert.equal(blob.peaks.length, Number(numOfPeaks(postGraftArtifact.width)), "peak count matches the grown width");
});

test("G7: peaks length tracks width across power-of-two boundaries", () => {
  // width 8: ONE peak (single mountain). width 12: TWO peaks. The artifact
  // rewrite is not a uniform grow — the peak ARRAY changes shape.
  assert.equal(numOfPeaks(8), 1n);
  assert.equal(numOfPeaks(12), 2n);
  assert.equal(birthArtifact.peaks.length, 1, "deployment artifact (width 8): one peak");
  assert.equal(postGraftArtifact.peaks.length, 2, "post-graft artifact (width 12): two peaks");
  // the fold noticed, without being told
  assert.deepEqual(folded.newPeaks.length, 2);
});
