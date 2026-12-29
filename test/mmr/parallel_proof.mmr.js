// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/parallel_proof.test.js — THE PROOF PYRAMID'S NETS (P1..).
// The read-path sibling of pyramid.test.js: same machinery, opposite
// direction — instead of folding a whole schedule to a root, it proves
// ONE leaf (a schedule window) from the artifact, in parallel.
//
//   P1  the stitcher: stitchSiblings(...) === partialMountain(...).siblings
//       bit-for-bit, for several ordinals per mountain, at widths 96 and
//       320 (two and three mountains).
//
// The stitcher lives in plugin/src/fold-coordinator.js. The oracle is
// plugin/src/succession_library.js partialMountain — the exact function
// the sign path calls today.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, keccak256, AbiCoder } from "ethers";
import { partialMountain } from "../src/index.js";
import {
  getPeakIndexes, heightAt, getLeafIndex, hashLeaf, hashBranch, getSize, getChildren, peakBagging,
} from "../src/index.js";
import { stitchSiblings, verifyStitched, clampFineSplit } from "../src/index.js";

// ---------- the fixture ----------
const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const fam = HDNodeWallet.fromExtendedKey(root.derivePath("m/44'/60'/23571113'").extendedKey).deriveChild(0);
const recipe = (addr) => keccak256(AbiCoder.defaultAbiCoder().encode(["address"], [addr]));
const leafAtOf = (width) => {
  const f = (i) => recipe(fam.deriveChild(i).address);
  f.width = width;
  return f;
};

// the oracle tree: every node position -> hash (small widths only)
function fullTree(leafAt, width) {
  const node = new Map();
  for (let i = 0; i < width; i++) {
    const pos = getLeafIndex(BigInt(i + 1));
    node.set(pos, hashLeaf(pos, leafAt(i)));
  }
  for (let pos = 1n; pos <= getSize(BigInt(width)); pos++) {
    if (heightAt(pos) === 1) continue;
    const h = heightAt(pos);
    const left = pos - (1n << BigInt(h - 1));
    if (left < 1n || !node.has(left) || !node.has(pos - 1n)) continue;
    node.set(pos, hashBranch(pos, node.get(left), node.get(pos - 1n)));
  }
  const peaks = [];
  for (const p of getPeakIndexes(width)) peaks.push(node.get(p));
  return { node, peaks };
}

// THE ORACLE'S OWN DECOMPOSITION: for a given ordinal, find its containing
// mountain and the sub-mountains of `subSize` inside it, then the
// stitcher's four inputs (all derived from the oracle tree, as a worker
// would have derived them).
function stitchInputs({ leafAt, width, ordinal, subSize }) {
  const { node, peaks } = fullTree(leafAt, width);
  const peakIdx = getPeakIndexes(width);
  let leavesBefore = 0;
  for (let pi = 0; pi < peakIdx.length; pi++) {
    const h = heightAt(peakIdx[pi]);
    const span = 1 << (h - 1);
    if (leavesBefore + span >= ordinal) {
      const summitPos = peakIdx[pi];
      // sub-mountains of subSize inside this mountain (leaf-range aligned)
      const subs = [];
      for (let off = 0; off < span; off += subSize) {
        const leafPos = getLeafIndex(BigInt(leavesBefore + off + 1)); // first leaf of the sub
        const subH = Math.log2(subSize) + 1;
        let subSummit = leafPos;
        while (heightAt(subSummit) !== subH) subSummit += 1n;
        subs.push({ pos: subSummit, hash: node.get(subSummit) });
      }
      // the target's sub-mountain and its SHIFTED local path: the worker
      // folds at GLOBAL positions (buildChunk shift = getSize(subOff)), so
      // the path hashes are the global ones. Walk it from the oracle map
      // with the dialect's own structure: leaf -> sub-summit, at each
      // level the other child.
      const localOrdinal = ordinal - leavesBefore;
      const subIndex = Math.floor((localOrdinal - 1) / subSize);
      const subOff = leavesBefore + subIndex * subSize;
      const subSummitPos = subs[subIndex].pos;
      const subH = heightAt(subSummitPos);
      let leafPos = getLeafIndex(BigInt(ordinal));
      const localPath = [];
      let cursor = leafPos;
      for (let h = 1; h < subH; h++) {
        let parent = cursor + 1n;
        while (heightAt(parent) !== h + 1) parent += 1n;
        const [l, r] = getChildren(parent);
        const sib = cursor === l ? r : l;
        localPath.push(node.get(sib));
        cursor = parent;
      }
      if (cursor !== subSummitPos) throw new Error("climb missed the sub-summit");
      return { localPath, subSummitPos, subs, summitPos, peaks, node };
    }
    leavesBefore += span;
  }
  throw new Error("no mountain");
}

test("P1: stitchSiblings equals partialMountain's siblings bit-for-bit (width 96)", () => {
  const W = 96;
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  for (const ordinal of [1, 32, 33, 64, 65, 96]) {
    const serial = partialMountain(leafAt, ordinal, peaks);
    const { localPath, subSummitPos, subs, summitPos } = stitchInputs({ leafAt, width: W, ordinal, subSize: 8 });
    const stitched = stitchSiblings({ localPath, subSummitPos, subs, summitPos });
    assert.deepEqual(stitched.map(String), serial.siblings.map(String), `ordinal ${ordinal}`);
    assert.equal(stitched.length, serial.siblings.length, `ordinal ${ordinal} length`);
  }
});

test("P1b: stitchSiblings equals partialMountain's siblings bit-for-bit (width 320)", () => {
  const W = 320; // 256 + 64
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  for (const ordinal of [1, 128, 256, 257, 320]) {
    const serial = partialMountain(leafAt, ordinal, peaks);
    const { localPath, subSummitPos, subs, summitPos } = stitchInputs({ leafAt, width: W, ordinal, subSize: 16 });
    const stitched = stitchSiblings({ localPath, subSummitPos, subs, summitPos });
    assert.deepEqual(stitched.map(String), serial.siblings.map(String), `ordinal ${ordinal}`);
  }
});

// ---------- P2: THE SEAL STILL FIRES ----------
//
// partialMountain's own seal: the mountain is folded, the recomputed
// summit is compared to the stored peak, a mismatch throws. The parallel
// path never folds the mountain — its seal is the CLIMB: the leaf, up the
// stitched siblings, must land on the stored peak (verifyStitched).
//
// Both paths must refuse a corrupted peak; and the parallel path must
// also refuse a corrupted SUB-SUMMIT (a stitch input) — the climb lands
// somewhere else, loudly.

test("P2a: serial seal — a corrupted peak makes partialMountain refuse loudly", () => {
  const W = 96;
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  const badPeaks = [...peaks];
  badPeaks[0] = "0x" + "ff".repeat(32);
  assert.throws(
    () => partialMountain(leafAt, 33, badPeaks),
    /recomputed summit .* != stored peak/,
    "partialMountain must refuse a corrupted peak"
  );
});

test("P2b: parallel seal — a corrupted peak makes verifyStitched refuse loudly", () => {
  const W = 96;
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  const ordinal = 33;
  const { localPath, subSummitPos, subs, summitPos } = stitchInputs({ leafAt, width: W, ordinal, subSize: 8 });
  const stitched = stitchSiblings({ localPath, subSummitPos, subs, summitPos });
  const leafDataHash = leafAt(ordinal - 1);
  const goodPeak = peaks[0];
  // honest: the climb lands on the peak
  const climbed = verifyStitched({ leafOrdinal: ordinal, leafDataHash, siblings: stitched, peak: goodPeak });
  assert.equal(String(climbed.cursorIndex), String(summitPos), "climb lands on the mountain summit");
  // corrupted peak: refuse
  const badPeak = "0x" + "ff".repeat(32);
  assert.throws(
    () => verifyStitched({ leafOrdinal: ordinal, leafDataHash, siblings: stitched, peak: badPeak }),
    /recomputed summit .* != stored peak/,
    "verifyStitched must refuse a corrupted peak"
  );
});

test("P2c: parallel seal — a corrupted sub-summit changes the stitch and the climb refuses", () => {
  const W = 96;
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  const ordinal = 33;
  const { localPath, subSummitPos, subs, summitPos } = stitchInputs({ leafAt, width: W, ordinal, subSize: 8 });
  const badSubs = subs.map((s, i) => (i === 0 ? { ...s, hash: "0x" + "ee".repeat(32) } : s));
  const stitched = stitchSiblings({ localPath, subSummitPos, subs: badSubs, summitPos });
  const leafDataHash = leafAt(ordinal - 1);
  assert.throws(
    () => verifyStitched({ leafOrdinal: ordinal, leafDataHash, siblings: stitched, peak: peaks[0] }),
    /recomputed summit .* != stored peak/,
    "a corrupted sub-summit must be caught by the seal"
  );
});

// ---------- P3: END-TO-END BLOB EQUALITY ----------
//
// The parallel proof must produce a blob the contract's verifier cannot
// tell apart from the serial one. This net:
//   - runs parallelProof through REAL node worker_threads (the derivation
//     contract: xpub in, summit + local path out),
//   - assembles the blob in the contract's struct order,
//   - verifies it EXACTLY as the contract verifies it (the JS mirror of
//     MMR.inclusionProof + the SerialSigner checks), and
//   - asserts the parallel blob is bit-for-bit the serial blob.

const P3_WORKER_SRC = `
const { parentPort } = require("node:worker_threads");
(async () => {
  const { foldRange } = await import(${JSON.stringify(new URL("../src/index.js", import.meta.url).href)});
  parentPort.on("message", async (msg) => {
    try {
      const r = await foldRange({ xpub: msg.xpub, startIdx: msg.startIdx, endIdx: msg.endIdx, subSize: msg.subSize, targetOrdinal: msg.targetOrdinal ?? null });
      parentPort.postMessage({ id: msg.id, ok: true, summitHash: r.summitHash, width: String(r.width), ...(r.localPath ? { localPath: r.localPath } : {}) });
    } catch (e) { parentPort.postMessage({ id: msg.id, ok: false, error: e.message }); }
  });
})();
`;

import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parallelProof, nodeWorkerSpawner } from "../src/index.js";
import { xpubForLane, MESSAGE_LANE_ROOT, serialDigestJS, leanLeafAddress, serialSignPersonal, makeProofBuilder } from "../src/index.js";
import { ethers } from "ethers";

function makeNodeWorker() {
  const dir = mkdtempSync(join(tmpdir(), "pp3-"));
  const workerPath = join(dir, "chunk-worker.cjs");
  writeFileSync(workerPath, P3_WORKER_SRC);
  return workerPath;
}

// THE CONTRACT MIRROR — MMR.inclusionProof (deps/solidity-mmr/contracts/MMR.sol)
// in JS, step for step: root from peaks, locate the mountain, climb down to
// the leaf, climb up with the siblings, compare to the target peak.
function inclusionProofMirror({ root, width, index, value, peaks, siblings }) {
  const size = getSize(BigInt(width));
  if (size < BigInt(index)) throw new Error("Index is out of range");
  // root == peakBagging(size, peaks) — peakBagging is keccak(size ‖ keccak(size ‖ peaks))
  const bagged = peakBagging(width, peaks);
  if (bagged.toLowerCase() !== root.toLowerCase()) throw new Error("Invalid root hash from the peaks");
  // the mountain covering index (peakIndexes[i] >= index)
  const peakIdx = getPeakIndexes(width);
  let cursor = 0n, targetPeak = null;
  for (let i = 0; i < peakIdx.length; i++) {
    if (peakIdx[i] >= BigInt(index)) { targetPeak = peaks[i]; cursor = peakIdx[i]; break; }
  }
  if (targetPeak == null) throw new Error("Target is not found");
  // climb down: record the path from the peak to the leaf
  const path = new Array(siblings.length + 1);
  let height = siblings.length + 1;
  let idx = BigInt(index);
  while (height > 0) {
    path[--height] = cursor;
    if (cursor === idx) break;
    const [l, r] = getChildren(cursor);
    cursor = idx > l ? r : l;
  }
  // climb up: node = hashLeaf(leaf) then hashBranch with siblings
  let node;
  while (height < path.length) {
    cursor = path[height];
    if (height === 0) node = hashLeaf(cursor, keccak256(value));
    else if (cursor - 1n === path[height - 1]) node = hashBranch(cursor, siblings[height - 1], node);
    else node = hashBranch(cursor, node, siblings[height - 1]);
    height++;
  }
  if (node.toLowerCase() !== String(targetPeak).toLowerCase()) throw new Error("Hashed peak is invalid");
  return true;
}

function makeP3Blob({ height, serialKey, signature, proof, width, peaks }) {
  const blob = {
    height: String(height), serialKey, signature,
    leafNode: proof.leafPosition, width,
    siblings: proof.siblings, peaks,
  };
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]", "bytes32[]"],
    [blob.height, blob.serialKey, blob.signature, blob.leafNode, blob.width, blob.siblings, blob.peaks]);
  return { blob, encoded };
}

test("P3: parallelProof blob equals the serial blob and verifies as the contract does", async () => {
  const W = 32;
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  const root = peakBagging(W, peaks);
  const ordinal = 30;
  const window = ordinal - 1;

  // worker_threads: the real derivation contract
  const workerPath = makeNodeWorker();
  const spawn = nodeWorkerSpawner(workerPath);
  const xpub = xpubForLane(MNEMONIC, MESSAGE_LANE_ROOT);

  const parallel = await parallelProof({
    spawn, workerUrl: workerPath, xpub, width: W, ordinal, peaks,
    subSize: 4, subsPerMountain: 8,
  });

  // the serial oracle: partialMountain (the function the sign path calls)
  const serial = partialMountain(leafAt, ordinal, peaks);

  assert.deepEqual(parallel.siblings.map(String), serial.siblings.map(String), "parallel siblings == serial siblings");
  assert.equal(String(parallel.leafPosition), String(serial.leafPosition), "leafPosition");
  assert.equal(String(parallel.summitPosition), String(serial.summitPosition), "summitPosition");

  // the signature: the message-lane key for this window (the same mock-
  // device primitive serial_sign.test.js uses: the mnemonic's key at the
  // lane path)
  const serialKey = leanLeafAddress({ stemXpub: xpub, width: W }, window);
  const messageHash = ethers.keccak256(ethers.toUtf8Bytes("parallel proof P3"));
  const digest = serialDigestJS(12345, messageHash);
  const rootWallet = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
  const signingKey = new ethers.SigningKey(rootWallet.derivePath(`${MESSAGE_LANE_ROOT}${window}`).privateKey);
  const signature = signingKey.sign(digest).serialized;

  const { blob: pBlob, encoded: pEnc } = makeP3Blob({
    height: 12345, serialKey, signature, proof: parallel, width: W, peaks,
  });
  const { encoded: sEnc } = makeP3Blob({
    height: 12345, serialKey, signature, proof: serial, width: W, peaks,
  });
  assert.equal(pEnc, sEnc, "the encoded blob is bit-for-bit the same as the serial path's");

  // verify EXACTLY as the contract: leafNode == getLeafIndex(window+1);
  // recover(digest) == serialKey; inclusionProof(root, width, leafNode,
  // abi.encode(serialKey), peaks, siblings)
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
    ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]", "bytes32[]"], pEnc);
  assert.equal(BigInt(decoded[3]), getLeafIndex(BigInt(ordinal)), "leafNode == getLeafIndex(window+1)");
  const recovered = ethers.recoverAddress(digest, signature);
  assert.equal(recovered.toLowerCase(), serialKey.toLowerCase(), "ECDSA.recover(digest, sig) == serialKey");
  const value = ethers.AbiCoder.defaultAbiCoder().encode(["address"], [serialKey]);
  assert.equal(inclusionProofMirror({
    root, width: W, index: decoded[3], value, peaks: decoded[6], siblings: decoded[5],
  }), true, "the contract's inclusionProof accepts the parallel blob");
});

// ---------- THE SWAP (P5): serialSignPersonal through the pool ----------
//
// The colleague's ruling (Dec 24): 250 ms is not measurable by human
// standards — parallel ALWAYS when a pool is configured. This net drives
// the REAL pipeline (serialSignPersonal) twice with the same inputs: once
// with the default builder (serialProof — in-thread partialMountain), once
// with a parallel builder from makeProofBuilder (parallelProof over node
// worker_threads). The blobs must be identical, and the contract mirror
// must accept the parallel one.

const SWAP_LEAN = (() => {
  const W = 32;
  const leafAt = leafAtOf(W);
  const { peaks } = fullTree(leafAt, W);
  const xpub = xpubForLane(MNEMONIC, MESSAGE_LANE_ROOT);
  return {
    artifact: {
      version: 1, kind: "lean", lane: MESSAGE_LANE_ROOT,
      stemXpub: xpub, width: W, peaks, root: peakBagging(W, peaks),
      deployHeight: 1000,
    },
    xpub,
  };
})();

function swapShim(liveRoot, blockNumber, maxAhead) {
  const rootIface = new ethers.Interface(["function serialRoot() view returns (bytes32)"]);
  const maxIface = new ethers.Interface(["function maxHeightAhead() view returns (uint64)"]);
  return {
    getBlockNumber: async () => blockNumber,
    call: async ({ data }) => {
      if (data === rootIface.encodeFunctionData("serialRoot", []))
        return ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [liveRoot]);
      if (data === maxIface.encodeFunctionData("maxHeightAhead", []))
        return ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [maxAhead]);
      throw new Error("swap shim: unexpected call " + String(data).slice(0, 10));
    },
  };
}

function swapDevice() {
  const rootWallet = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
  return {
    signSerialDigest: async (path, digest) =>
      new ethers.SigningKey(rootWallet.derivePath(path).privateKey).sign(digest).serialized,
  };
}

test("P5: serialSignPersonal with a makeProofBuilder builder == the serial path (bit-for-bit), contract accepts it", async () => {
  const { artifact, xpub } = SWAP_LEAN;
  const deployment = 1000;              // deployHeight
  const vw = 4;                    // validityWindow (matches default)
  const now = deployment + 20;          // window 5 open
  const height = now + 2;          // ceiling ok (maxAhead 100)
  const walletAddr = ethers.Wallet.createRandom().address;
  const messageHex = ethers.keccak256(ethers.toUtf8Bytes("swap net message")).slice(2);
  const pc = { messageHex, height };

  const device = swapDevice();
  const provider = swapShim(artifact.root, now, 100);

  const baseCfg = { RPC: "http://localhost:1", CHAIN_ID: 1, WALLET: walletAddr, MNEMONIC, provider };

  const logs = [];
  const log = (m) => logs.push(m);

  // 1) serial path (no pool)
  const serialRes = await serialSignPersonal(pc, baseCfg, log, device, artifact, deployment, vw);

  // 2) parallel path (pool configured)
  const workerPath = makeNodeWorker();
  const spawn = nodeWorkerSpawner(workerPath);
  const buildProof = makeProofBuilder({ spawn, workerUrl: workerPath, subSize: 4, subsPerMountain: 8 });
  const parallelRes = await serialSignPersonal(pc, baseCfg, log, device, artifact, deployment, vw, buildProof);

  assert.equal(parallelRes.encoded, serialRes.encoded, "the pool-assembled blob is bit-for-bit the serial blob");
  assert.deepEqual(
    parallelRes.blob.siblings.map(String), serialRes.blob.siblings.map(String), "siblings equal");
  assert.ok(logs.some((m) => /proof \(parallel\)/.test(m)), "the parallel path was actually taken");

  // the contract mirror accepts the parallel blob
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
    ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]", "bytes32[]"], parallelRes.encoded);
  const digest = serialDigestJS(height, messageHashOf(messageHex));
  const recovered = ethers.recoverAddress(digest, decoded[2]);
  assert.equal(recovered.toLowerCase(), decoded[1].toLowerCase(), "recover(digest, sig) == serialKey");
  const value = ethers.AbiCoder.defaultAbiCoder().encode(["address"], [decoded[1]]);
  assert.equal(inclusionProofMirror({
    root: artifact.root, width: artifact.width, index: decoded[3], value, peaks: decoded[6], siblings: decoded[5],
  }), true, "contract mirror accepts the pooled blob");
});

function messageHashOf(messageHex) {
  return ethers.keccak256(ethers.getBytes("0x" + messageHex));
}

// ---------- P6: the progress hook (the message-signing window's bar) ----------
//
// cfg.onProgress receives {phase, done?, total?} through the pipeline. The
// phases must arrive in order, end with blob, and — when the pool is in
// use — the proof phase must carry a real fraction (done/total of the
// sub-mountain summits), the only honest progress in the whole pipeline.
test("P6: cfg.onProgress phases in order, proof carries a real fraction", async () => {
  const { artifact } = SWAP_LEAN;
  const deployment = 1000, vw = 4, now = deployment + 20, height = now + 2;
  const messageHex = ethers.keccak256(ethers.toUtf8Bytes("progress net")).slice(2);
  const provider = swapShim(artifact.root, now, 100);
  const device = swapDevice();
  const events = [];
  const workerPath = makeNodeWorker();
  const cfg = {
    RPC: "http://localhost:1", CHAIN_ID: 1, WALLET: ethers.Wallet.createRandom().address,
    MNEMONIC, provider,
    onProgress: (e) => events.push(e),
  };
  const buildProof = makeProofBuilder({ spawn: nodeWorkerSpawner(workerPath), workerUrl: workerPath, subSize: 4, subsPerMountain: 8 });
  await serialSignPersonal({ messageHex, height }, cfg, () => {}, device, artifact, deployment, vw, buildProof);

  const phases = events.map((e) => e.phase);
  // order: anchor → ceiling → window → key → proof → digest → device → blob
  const order = ["anchor", "ceiling", "window", "key", "proof", "digest", "device", "blob"];
  let last = -1;
  for (const p of phases) {
    const i = order.indexOf(p);
    assert.ok(i >= 0, `unknown phase ${p}`);
    assert.ok(i >= last, `phase ${p} out of order`);
    last = i;
  }
  assert.equal(phases[0], "anchor");
  assert.equal(phases.at(-1), "blob");

  const proofEvents = events.filter((e) => e.phase === "proof" && e.total);
  assert.ok(proofEvents.length > 0, "the proof reported progress with a total");
  assert.ok(proofEvents.every((e) => e.done >= 1 && e.done <= e.total), "done is within total");
  assert.equal(proofEvents.at(-1).done, proofEvents.at(-1).total, "the last proof tick is complete");
  assert.ok(proofEvents.at(-1).total > 1, "the pool split the mountain into several subs");
});

// ---------- P7: the stored sub-summits (Dec 24) ---------------------------
// The mine's foldCoordinator now collects each part's summitHash — the
// artifact can carry subSummits. parallelProof uses them: a sub whose
// range is covered by stored entries (merged with mergeState, like the
// mine's own chain) is a READ, not a fold. Only the target sub folds.
//
// The net: build an artifact from a real coordinator run, then prove the
// same ordinal twice — with and without subSummits — and require:
//   (a) the siblings are bit-for-bit identical;
//   (b) the stored path spawned FEWER workers (1, the target sub);
//   (c) a tampered stored sub-summit FAILS the seal loudly (verifyStitched
//       lands on the stored peak — a wrong hash cannot pass).

import { foldCoordinator } from "../src/index.js";

test("P7: stored sub-summits — fewer workers, identical proof, tamper caught", async () => {
  // W = 128: one mountain of 2^7 leaves; the mine's parts are 8 leaves
  // (partLeaves 8 → 16 stored entries), the proof's subs are 16 leaves
  // (subsPerMountain 8 → 8 subs). Fine-granularity storage, coarse reads.
  const W = 128;
  const xpub = xpubForLane(MNEMONIC, MESSAGE_LANE_ROOT);
  const leafAt = leafAtOf(W);
  // full-forest oracle: peaks are literally the first mountain's summit
  const tree = fullTree(leafAt, W);
  const peaks = getPeakIndexes(W).map((p) => tree.node.get(p));
  const root = peakBagging(BigInt(W), peaks);

  const workerPath = makeNodeWorker();
  const spawn = nodeWorkerSpawner(workerPath);

  // 1) the mine: foldCoordinator with partLeaves 8 (the stab's write path)
  const mined = await foldCoordinator({
    spawn, workerUrl: workerPath, xpub, width: W, partLeaves: 8, subSize: 4,
  });
  assert.equal(mined.subSummits?.length, 16, "the mine collected one sub-summit per 8-leaf part");
  assert.ok(mined.subSummits.every((s) => typeof s.hash === "string" && s.off >= 0), "sub-summits are {off, part, hash}");
  assert.deepEqual(mined.peaks.map(String), peaks.map(String), "the mine's peaks are the oracle's");

  const ordinal = 37; // inside the mountain, mid-sub

  // 2) a run WITHOUT stored sub-summits: every sub folds
  let spawnsPlain = 0;
  const spawnPlain = async (u) => { spawnsPlain++; return spawn(u); };
  const plain = await parallelProof({
    spawn: spawnPlain, workerUrl: workerPath, xpub, width: W, ordinal, peaks,
    subSize: 4, subsPerMountain: 8,
  });

  // 3) a run WITH the stored sub-summits: only the target sub folds
  let spawnsStored = 0;
  const spawnStored = async (u) => { spawnsStored++; return spawn(u); };
  const stored = await parallelProof({
    spawn: spawnStored, workerUrl: workerPath, xpub, width: W, ordinal, peaks,
    subSize: 4, subsPerMountain: 8, subSummits: mined.subSummits,
  });

  assert.deepEqual(stored.siblings.map(String), plain.siblings.map(String),
    "stored-sub-summit siblings == plain siblings, bit-for-bit");
  assert.equal(String(stored.leafPosition), String(plain.leafPosition));
  assert.equal(String(stored.summitPosition), String(plain.summitPosition));
  assert.ok(spawnsStored < spawnsPlain,
    `the stored path spawned fewer workers (${spawnsStored} < ${spawnsPlain})`);
  assert.equal(spawnsStored, 1, "only the target sub folds when every other sub is stored");

  // 4) tamper: flip one stored sub-summit's hash — the seal must throw
  const bad = mined.subSummits.map((s) => ({ ...s }));
  bad[0].hash = "0x" + "00".repeat(32);
  await assert.rejects(
    () => parallelProof({
      spawn: nodeWorkerSpawner(workerPath), workerUrl: workerPath, xpub, width: W, ordinal, peaks,
      subSize: 4, subsPerMountain: 8, subSummits: bad,
    }),
    /seal|recomputed|mismatch|verify/i,
    "a tampered stored sub-summit fails the seal",
  );

  // 5) THE FINE SPLIT (Dec 25): the leaf's entry is folded by fineSplit
  //    workers (256 leaves each at the genesis shape), their slice summits
  //    stitched up to the entry's summit. Here the sub is 8 leaves (the
  //    fixture's part size) and fineSplit 4 → slices of 2 leaves. The
  //    siblings must equal the stored (single-worker) proof bit-for-bit,
  //    and the workers must be the fineSplit ones (4), not 1.
  let spawnsFine = 0;
  const spawnFine = async (u) => { spawnsFine++; return spawn(u); };
  const fine = await parallelProof({
    spawn: spawnFine, workerUrl: workerPath, xpub, width: W, ordinal, peaks,
    subSize: 4, subsPerMountain: 8, subSummits: mined.subSummits, fineSplit: 4,
  });
  assert.deepEqual(fine.siblings.map(String), stored.siblings.map(String),
    "fine-split siblings == stored siblings, bit-for-bit");
  assert.equal(spawnsFine, 4, "the entry folded as 4 slices (fineSplit workers)");
});

// ---------- T-variable: clampFineSplit, the machine's worker count ----------
// parallelProof takes fineSplit as a VARIABLE worker count: the caller
// passes what the machine has (navigator.hardwareConcurrency); the clamp
// reduces the request to what the entry's geometry allows — a power of two
// that divides the span and leaves a power-of-two slice of >= 2 leaves.
// A legal request passes through unchanged.
test("T-variable: clampFineSplit — legal powers pass, illegal requests clamp down", () => {
  // entry span 256: legal splits are 1,2,4,8,16,32,64,128 (slice >= 2)
  for (const want of [1, 2, 4, 8, 16, 32, 64, 128]) {
    assert.equal(clampFineSplit(want, 256), want, `legal ${want} passes through`);
  }
  // non-powers clamp to the power of two at or below
  assert.equal(clampFineSplit(3, 256), 2);
  assert.equal(clampFineSplit(5, 256), 4);
  assert.equal(clampFineSplit(12, 256), 8);
  assert.equal(clampFineSplit(24, 256), 16);
  assert.equal(clampFineSplit(48, 256), 32);
  // a request whose slice would be one leaf (or no power-of-two slice) clamps
  assert.equal(clampFineSplit(256, 256), 128);
  assert.equal(clampFineSplit(1000, 256), 128);
  assert.equal(clampFineSplit(1024, 256), 128);
  // degenerate requests -> 1 (the old single-worker shape)
  assert.equal(clampFineSplit(0, 256), 1);
  assert.equal(clampFineSplit(undefined, 256), 1);
  assert.equal(clampFineSplit(NaN, 256), 1);
  // a span that is not a power of two: only splits leaving a power-of-two
  // slice and dividing the span are legal (24 -> 24/2=12, 24/4=6, 24/8=3 all
  // non-powers of two; 24/1 = 24 is not a power of two either — a
  // non-power-of-two span only admits 1 here)
  assert.equal(clampFineSplit(8, 24), 1);
  assert.equal(clampFineSplit(8, 2048), 8);
  assert.equal(clampFineSplit(16, 2048), 16);
  assert.equal(clampFineSplit(24, 2048), 16);
  assert.equal(clampFineSplit(64, 2048), 64);
});

test("T-variable: parallelProof clamps an out-of-geometry fineSplit to the same answer", async () => {
  // the fixture's sub span is 8 leaves; fineSplit 4 = 2-leaf slices (legal).
  // Request 4 from a honest machine: same proof as the stored single-worker one.
  // (The clamp itself is pinned above; this pins the call site uses it.)
  const W = 128, subSize = 4, subsPerMountain = 8, partLeaves = 8, ordinal = 37;
  const xpub = xpubForLane(MNEMONIC, MESSAGE_LANE_ROOT);
  const leafAt = leafAtOf(W);
  const tree = fullTree(leafAt, W);
  const peaks = getPeakIndexes(W).map((p) => tree.node.get(p));
  const workerPath = makeNodeWorker();
  const spawn = nodeWorkerSpawner(workerPath);

  const mined = await foldCoordinator({
    spawn, workerUrl: workerPath, xpub, width: W, partLeaves, subSize,
  });

  // the target entry's span is the mine's part size (8 leaves); fineSplit 4
  // is legal (slices of 2). Request 3 is not a power of two: it clamps to 2,
  // and the proof must still come out identical to the single-worker one.
  const stored = await parallelProof({
    spawn, workerUrl: workerPath, xpub, width: W, ordinal, peaks,
    subSize, subsPerMountain, subSummits: mined.subSummits,
  });
  let spawns = 0;
  const spawnCount = async (u) => { spawns++; return spawn(u); };
  const clamped = await parallelProof({
    spawn: spawnCount, workerUrl: workerPath, xpub, width: W, ordinal, peaks,
    subSize, subsPerMountain, subSummits: mined.subSummits, fineSplit: 3,
  });
  assert.deepEqual(clamped.siblings.map(String), stored.siblings.map(String),
    "a clamped request still produces the stored proof, bit-for-bit");
  assert.equal(spawns, 2, "inside the entry: 2 slices (3 clamps to 2)");
});
