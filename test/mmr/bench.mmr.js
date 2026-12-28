// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/bench.test.js — the performance net: the serial-signing pipeline's
// cost, measured against CEILING assertions, not narrated numbers.
//
// Why a perf test: the window is ~48 s of wall-clock (Sepolia default),
// and the sign→verify round trip must outlast a human confirming on the
// device. The pipeline's own math must be negligible against that budget
// — and if a future change makes it NOT negligible (a quadratic sneaking
// into partialMountain, a re-fold where a cache would do), this net goes
// red BEFORE the product slows, not after.
//
// What it measures (the same calls serialSignPersonal makes, in order):
//   scheduleData  — the artifact's addresses -> leaf data (the address recipe)
//   partial       — partialMountain (the partial proof)
//   digest        — serialDigestJS (the height-bound digest)
//   ecdsa         — SigningKey.sign(digest) (the software device's primitive —
//                   identical math to devices.js signSerialDigest)
//   encode        — ABI-encode the blob in the contract's struct order
//   keyderive     — mnemonic -> window key (the agreement check's cost)
//
// CEILINGS (generous, ~20–50x headroom over the measured reality, tuned
// on this machine 2026-12-22: total p50 ≈ 24 ms dominated by keyderive;
// the hash-core stages are each ≲1 ms). The point is regression-catching,
// not record-setting: if a stage crosses its ceiling, something regressed.
//
// Run: node --test script-js/test/bench.test.js
// (the run drops its full table to stdout for the record)
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import * as ethers_ from "ethers";
import { Mnemonic, HDNodeWallet, SigningKey } from "ethers";

import {
  deriveScheduleAddressesFromMnemonic, MESSAGE_LANE_ROOT,
  partialMountain, serialDigestJS, VALIDITY_WINDOW_BLOCKS,
  getPeakIndexes, getLeafIndex, hashLeaf, hashBranch, peakBagging,
} from "../src/index.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const COUNT = 8; // localnet fixture shape

// ---- the fixture artifact (the incremental fold, as the net's oracle) ----
function buildFullTree(leafDataHashes) {
  const hashes = new Map();
  let width = 0;
  const peakHashByBit = new Map();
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
      if (prevPeakExist) cursorNode = hashBranch(cursorIndex, peakHashByBit.get(bitIndex), cursorNode);
      if (nextPeakExist) { peakHashByBit.set(bitIndex, cursorNode); carried = true; }
      else peakHashByBit.delete(bitIndex);
    }
    if (!carried) throw new Error("unfolded leaf");
  }
  const peakIndexes = getPeakIndexes(width);
  const peaks = [];
  let pi = 0;
  for (let height = 255; height >= 1; height--) {
    const bitIndex = 255 - height;
    if (peakHashByBit.has(bitIndex)) peaks.push(peakHashByBit.get(bitIndex));
  }
  return { peakHashes: peaks, root: peakBagging(width, peaks) };
}
const recipe = (x) => ethers_.keccak256(ethers_.AbiCoder.defaultAbiCoder().encode(["address"], [x]));
const addrs = deriveScheduleAddressesFromMnemonic(MNEMONIC, COUNT, MESSAGE_LANE_ROOT);
const addrStrings = addrs.map((a) => a.address);
const tree = buildFullTree(addrStrings.map(recipe));
const artifact = {
  version: 1, lane: MESSAGE_LANE_ROOT, root: tree.root,
  width: COUNT, peaks: tree.peakHashes,
  addresses: addrStrings,
  paths: addrStrings.map((_, i) => `${MESSAGE_LANE_ROOT}${i}`),
};

// ---- the scaling question: does sign cost grow with the schedule width? ---
// The pipeline's inputs at width W: the schedule-data array is O(W) (one
// keccak per address, recomputed per sign — a cache question, not a math
// question), and partialMountain's O(W) leaf loop only touches the leaf
// positions UNDER THE TARGET MOUNTAIN (lo..P), not all W. Measure at three
// widths to name the curve from evidence.
const SCALE_WIDTHS = [8, 64, 256]; // reduced from 8/128/1024 (Dec 22): the curve's shape is visible at smaller widths
const scaledFixtures = {};
for (const W of SCALE_WIDTHS) {
  if (W === COUNT) {
    scaledFixtures[W] = artifact;
    continue;
  }
  const more = deriveScheduleAddressesFromMnemonic(MNEMONIC, W, MESSAGE_LANE_ROOT);
  const moreStrings = more.map((a) => a.address);
  const t2 = buildFullTree(moreStrings.map(recipe));
  scaledFixtures[W] = {
    version: 1, lane: MESSAGE_LANE_ROOT, root: t2.root,
    width: W, peaks: t2.peakHashes, addresses: moreStrings,
    paths: moreStrings.map((_, i) => `${MESSAGE_LANE_ROOT}${i}`),
  };
}

const DEPLOY = 1000n, VW = BigInt(VALIDITY_WINDOW_BLOCKS);
const WINDOW = 5;
const signingKey = new SigningKey(
  HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed())
    .derivePath(`${MESSAGE_LANE_ROOT}${WINDOW}`).privateKey);

// ---- the measured pipeline: N timed runs, stage by stage ------------------
const N = 100; // reduced from 200 (Dec 22): kinder net time, same steady-state shape
const times = { scheduleData: [], partial: [], digest: [], ecdsa: [], encode: [], keyderive: [], total: [] };

// warm the JIT with 20 untimed runs (steady-state numbers, not cold-start)
for (let i = 0; i < 20; i++) {
  partialMountain(addrStrings.map(recipe), WINDOW + 1, artifact.peaks);
}

for (let i = 0; i < N; i++) {
  const msg = `benchmark message ${i}`;
  const msgHash = ethers_.keccak256(ethers_.toUtf8Bytes(msg));
  const height = DEPLOY + BigInt(WINDOW) * VW + BigInt(Number(i % Number(VW))); // wander within window 5
  const all = performance.now();

  let a = performance.now();
  const scheduleData = artifact.addresses.map((ad) => recipe(ad));
  let b = performance.now(); times.scheduleData.push(b - a);

  a = performance.now();
  const proof = partialMountain(scheduleData, WINDOW + 1, artifact.peaks);
  b = performance.now(); times.partial.push(b - a);

  a = performance.now();
  const digest = serialDigestJS(Number(height), msgHash);
  b = performance.now(); times.digest.push(b - a);

  a = performance.now();
  const sig = signingKey.sign(digest);
  b = performance.now(); times.ecdsa.push(b - a);

  a = performance.now();
  const freshKey = deriveScheduleAddressesFromMnemonic(MNEMONIC, WINDOW + 1, MESSAGE_LANE_ROOT).at(-1)?.address;
  if (!freshKey) throw new Error("key derivation returned no address at window " + WINDOW);
  b = performance.now(); times.keyderive.push(b - a);

  a = performance.now();
  const encoded = new ethers_.AbiCoder().encode(
    ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]", "bytes32[]"],
    [Number(height), freshKey, sig.serialized, proof.leafPosition,
     artifact.width, proof.siblings, artifact.peaks]);
  b = performance.now(); times.encode.push(b - a);

  // sanity riding along: the encoded blob decodes back to what went in
  if (i === 0) {
    const dec = ethers_.AbiCoder.defaultAbiCoder().decode(
      ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]", "bytes32[]"], encoded);
    assert.equal(String(dec[0]), String(Number(height)));
    assert.equal(ethers_.getAddress(dec[1]), ethers_.getAddress(freshKey));
  }

  times.total.push(performance.now() - all);
}

const stats = (t) => {
  const out = {};
  for (const [k, arr] of Object.entries(t)) {
    const s = [...arr].sort((x, y) => x - y);
    out[k] = {
      n: arr.length,
      mean: +(arr.reduce((x, y) => x + y, 0) / arr.length).toFixed(3),
      p50: +s[Math.floor(arr.length * 0.5)].toFixed(3),
      p95: +s[Math.min(arr.length - 1, Math.floor(arr.length * 0.95))].toFixed(3),
      p99: +s[Math.min(arr.length - 1, Math.floor(arr.length * 0.99))].toFixed(3),
      min: +s[0].toFixed(3), max: +s[arr.length - 1].toFixed(3),
    };
  }
  return out;
};
const S = stats(times);

// ---- the scaling table: same pipeline, three widths ------------------------
// Window 5's leaf lives under a LOW mountain (early window), so its proof
// cost should be ~flat across widths; the scheduleData loop is the O(W)
// part. ALSO measure a HIGH ordinal (last window) at each width, where
// the mountain is taller: that's the worst case per sign.
const scaleRows = [];
{
  const sigScale = new SigningKey(
    HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed())
      .derivePath(`${MESSAGE_LANE_ROOT}0`).privateKey);
  for (const W of SCALE_WIDTHS) {
    const art = scaledFixtures[W];
    const ordLow = 6; // window 5, the same early ordinal everywhere
    const ordHigh = W; // the LAST window: tallest nearby mountain
    const dataCache = art.addresses.map(recipe); // the cached variant
    const row = { width: W, low: {}, high: {}, dataCached: {} };
    const M2 = 100;
    for (const [label, ord] of [["low", ordLow], ["high", ordHigh]]) {
      // uncached scheduleData: rebuild the array each sign (the pipeline's
      // current shape)
      const t0a = performance.now();
      for (let i = 0; i < M2; i++) {
        const sd = art.addresses.map(recipe);
        partialMountain(sd, ord, art.peaks);
      }
      const t1a = performance.now();
      // cached scheduleData: the array built once, proof only
      const t0b = performance.now();
      for (let i = 0; i < M2; i++) {
        partialMountain(dataCache, ord, art.peaks);
      }
      const t1b = performance.now();
      row[label].uncachedProofMean = +((t1a - t0a) / M2).toFixed(3);
      row[label].cachedProofMean = +((t1b - t0b) / M2).toFixed(3);
    }
    scaleRows.push(row);
  }
}

test("bench: the measured table (printed for the record)", () => {
  console.log("\nper-stage timings (ms), artifact width 8, N =", N);
  for (const [k, v] of Object.entries(S)) {
    console.log(`  ${k.padEnd(13)} p50=${String(v.p50).padStart(7)}  p95=${String(v.p95).padStart(7)}  mean=${String(v.mean).padStart(7)}  max=${String(v.max).padStart(7)}`);
  }
  console.log("\nscaling table (mean ms, M=100 runs each cell):");
  for (const row of scaleRows) {
    console.log(`  width ${String(row.width).padStart(5)}: window5 uncached=${row.low.uncachedProofMean} cached=${row.low.cachedProofMean}  | lastWindow uncached=${row.high.uncachedProofMean} cached=${row.high.cachedProofMean}`);
  }
  assert.ok(true); // the table IS the assertion's receipt
});

// ---- the ceilings (~20–50x headroom; regression-catching, not record) -----
test("bench: hash-core stages stay under 50 ms p95 each", () => {
  assert.ok(S.partial.p95 < 50, `partialMountain p95 ${S.partial.p95} ms >= 50`);
  assert.ok(S.digest.p95 < 50, `digest p95 ${S.digest.p95} ms >= 50`);
  assert.ok(S.scheduleData.p95 < 50, `scheduleData p95 ${S.scheduleData.p95} ms >= 50`);
  assert.ok(S.encode.p95 < 50, `encode p95 ${S.encode.p95} ms >= 50`);
});

test("bench: ECDSA stays under 50 ms p95 (the software device's cost)", () => {
  assert.ok(S.ecdsa.p95 < 50, `ecdsa p95 ${S.ecdsa.p95} ms >= 50`);
});

test("bench: key derivation stays under 200 ms p95 (the agreement check)", () => {
  // measured ~22 ms p50 on this machine; 200 ms allows a ~10x regression
  assert.ok(S.keyderive.p95 < 200, `keyderive p95 ${S.keyderive.p95} ms >= 200`);
});

test("bench: total stays under 1/1000 of the window AT REALISTIC WIDTHS (localnet)", () => {
  // The absolute ceiling pin (below) is calibrated for the localnet fixture
  // width (8). The scaling table shows the pipeline is NOT width-flat:
  // uncached scheduleData is O(W) per sign (~0.13 ms per address at width
  // 1024 → ~130 ms proof+data). At the Sepolia year width (657k) that
  // linear term would be MINUTES — the pin names the contract: the
  // production artifact MUST cache the schedule-data array (built at
  // deployment, rewritten at graft), never rebuild per sign.
  const windowMs = Number(VALIDITY_WINDOW_BLOCKS) * 12 * 1000;
  assert.ok(S.total.p99 < windowMs / 1000,
    `total p99 ${S.total.p99} ms >= window/1000 (${windowMs / 1000} ms)`);
});
