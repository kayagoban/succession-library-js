#!/usr/bin/env node
// test/merkle_vanilla.test.js — the intent tests for the vanilla tree.
//
// THE JOB (kept in sight): root + artifact → optional cache → proof → sign.
//
//   V1 — the mine: foldCoordinatorInThread derives from the xpub and folds;
//        its root equals the OZ StandardMerkleTree root (the authority).
//   V2 — the artifact: makeLeanArtifact carries root/width; a width that
//        is not a power of two is refused; width 0 is refused.
//   V3 — the proof: serialProof returns {leafIndex, siblings} sealed against
//        the root; siblings equal the OZ tree's proof at the same leafIndex.
//   V4 — the blob: leafIndex is 0-based; the ABI struct is the contract's
//        order (uint64, address, bytes, uint256, uint256, bytes32[]).
//   V5 — the signing gate: anchor refuses a root that is not the live
//        serialRoot; the pipeline signs only after the anchor passes.
//   V6 — signature verifies: recover(digest) == the window's serialKey.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";

import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  xpubForLane, deriveScheduleAddressesFromMnemonic,
  foldCoordinatorInThread, makeLeanArtifact, leanLeafHashAt, serialProof,
  serialSignPersonal, serialDigestJS, windowOfJS, anchorArtifact,
  merkle_buildSlice, merkle_verifySlicePath, merkleLeafHash, merkleNodeHash,
} from "../src/index.js";
import { merkle_verify as merkleVerify } from "../src/merkle/tree.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC);
const WIDTH = 8; // a power of two
const ORIGIN = 1000; // the schedule begins here (== BIRTH_HEIGHT); leaf i = ORIGIN + i*VW
const BIRTH_HEIGHT = 1000;
const VW = VALIDITY_WINDOW_BLOCKS;

const addressesOf = (xpub, n) => {
  const stem = HDNodeWallet.fromExtendedKey(xpub);
  const fam = stem.deriveChild(0);
  return Array.from({ length: n }, (_, i) => fam.deriveChild(ORIGIN + i * VW).address);
};

test("V1: the mine — foldCoordinatorInThread's root equals the OZ tree root", () => {
  const r = foldCoordinatorInThread({ xpub: XPUB, width: WIDTH, partLeaves: WIDTH, scheduleOrigin: ORIGIN, validityWindow: VW });
  const addrs = addressesOf(XPUB, WIDTH);
  const oz = StandardMerkleTree.of(addrs.map((a) => [a]), ["address"], { sortLeaves: false });
  assert.equal(r.root, oz.root);
  assert.equal(r.width, WIDTH);
});

test("V2: the artifact — root/width, no peaks; width must be a power of two, not 0", () => {
  const r = foldCoordinatorInThread({ xpub: XPUB, width: WIDTH, partLeaves: WIDTH, scheduleOrigin: ORIGIN, validityWindow: VW });
  const lean = makeLeanArtifact({ stemXpub: XPUB, width: WIDTH, root: r.root, scheduleOrigin: ORIGIN, validityWindow: VW });
  assert.equal(lean.width, WIDTH);
  assert.equal(lean.root, r.root);
  assert.equal("peaks" in lean, false);
  assert.throws(() => makeLeanArtifact({ stemXpub: XPUB, width: 6, root: r.root }), /power of two/);
  assert.throws(() => makeLeanArtifact({ stemXpub: XPUB, width: 0, root: r.root }), /positive integer/);
});

test("V3: the proof — serialProof is the slice path sealed against the root", () => {
  const r = foldCoordinatorInThread({ xpub: XPUB, width: WIDTH, partLeaves: WIDTH, scheduleOrigin: ORIGIN, validityWindow: VW });
  const lean = makeLeanArtifact({ stemXpub: XPUB, width: WIDTH, root: r.root, scheduleOrigin: ORIGIN, validityWindow: VW });
  const addrs = addressesOf(XPUB, WIDTH);
  const oz = StandardMerkleTree.of(addrs.map((a) => [a]), ["address"], { sortLeaves: false });
  for (const leafIndex of [0, 1, 3, WIDTH - 1]) {
    const p = serialProof(lean, leafIndex);
    assert.equal(p.leafIndex, leafIndex);
    assert.deepEqual(p.siblings, oz.getProof(leafIndex), `leafIndex ${leafIndex}`);
    // the OZ verifier accepts the OZ proof against the same root
    assert.equal(merkleVerify(oz.getProof(leafIndex), r.root, addrs[leafIndex]), true);
  }
});

test("V4: the blob — leafIndex 0-based, no peaks, ABI in the contract's order", async () => {
  const r = foldCoordinatorInThread({ xpub: XPUB, width: WIDTH, partLeaves: WIDTH, scheduleOrigin: ORIGIN, validityWindow: VW });
  const lean = makeLeanArtifact({ stemXpub: XPUB, width: WIDTH, root: r.root, scheduleOrigin: ORIGIN, validityWindow: VW });
  const addrs = addressesOf(XPUB, WIDTH);

  // window 2 → leafIndex 2 (0-based)
  const height = BIRTH_HEIGHT + 2 * VW + 1;
  const window = windowOfJS(height, BIRTH_HEIGHT, VW);
  assert.equal(Number(window), 2);

  const provider = makeShimProvider({ blockNumber: height, maxAhead: 1000, serialRoot: r.root });
  const cfg = { provider, WALLET: "0x" + "22".repeat(20), CHAIN_ID: 1, MNEMONIC, onProgress: () => {} };
  const DEVICE = makeMockDevice();

  const { blob, encoded } = await serialSignPersonal(
    { messageHex: "68656c6c6f", height }, cfg, () => {}, DEVICE, lean, BIRTH_HEIGHT, VW);

  assert.equal(blob.leafIndex, 2);
  assert.equal("peaks" in blob, false);
  assert.equal(blob.serialKey.toLowerCase(), addrs[2].toLowerCase());
  assert.equal(blob.width, WIDTH);

  const abi = new ethers.AbiCoder();
  const decoded = abi.decode(
    ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]"], encoded);
  assert.equal(Number(decoded[0]), height);
  assert.equal(decoded[1].toLowerCase(), addrs[2].toLowerCase());
  assert.equal(Number(decoded[3]), 2); // leafIndex
  assert.equal(Number(decoded[4]), WIDTH);
  assert.deepEqual(Array.from(decoded[5]), blob.siblings);
});

test("V5: the anchor refuses a root that is not the live serialRoot", async () => {
  const r = foldCoordinatorInThread({ xpub: XPUB, width: WIDTH, partLeaves: WIDTH, scheduleOrigin: ORIGIN, validityWindow: VW });
  const lean = makeLeanArtifact({ stemXpub: XPUB, width: WIDTH, root: r.root, scheduleOrigin: ORIGIN, validityWindow: VW });
  const live = r.root;
  const provider = {
    call: async () => ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [live]),
  };
  const ok = await anchorArtifact(provider, "0x" + "22".repeat(20), lean);
  assert.equal(ok.live.toLowerCase(), live.toLowerCase());

  const bad = makeLeanArtifact({
    stemXpub: XPUB, width: WIDTH,
    root: "0x" + "00".repeat(32),
    scheduleOrigin: ORIGIN, validityWindow: VW,
  });
  await assert.rejects(() => anchorArtifact(provider, "0x" + "22".repeat(20), bad), /not anchored/);
});

test("V6: signature verifies — recover(digest) == the window's serialKey", async () => {
  const r = foldCoordinatorInThread({ xpub: XPUB, width: WIDTH, partLeaves: WIDTH, scheduleOrigin: ORIGIN, validityWindow: VW });
  const lean = makeLeanArtifact({ stemXpub: XPUB, width: WIDTH, root: r.root, scheduleOrigin: ORIGIN, validityWindow: VW });
  const height = BIRTH_HEIGHT + 2 * VW + 1;
  const provider = makeShimProvider({ blockNumber: height, maxAhead: 1000, serialRoot: r.root });
  const cfg = { provider, WALLET: "0x" + "22".repeat(20), CHAIN_ID: 1, MNEMONIC, onProgress: () => {} };
  const DEVICE = makeMockDevice();
  const { blob, encoded } = await serialSignPersonal(
    { messageHex: "68656c6c6f", height }, cfg, () => {}, DEVICE, lean, BIRTH_HEIGHT, VW);
  const digest = serialDigestJS(height, ethers.keccak256(ethers.getBytes("0x" + "68656c6c6f")));
  const recovered = ethers.recoverAddress(digest, blob.signature);
  assert.equal(recovered.toLowerCase(), blob.serialKey.toLowerCase());
  assert.equal(recovered.toLowerCase(), leanLeafAddressLower(lean, 2));
});

// ---- helpers ---------------------------------------------------------------

function leanLeafAddressLower(lean, i) {
  const stem = HDNodeWallet.fromExtendedKey(lean.stemXpub);
  return stem.deriveChild(0).deriveChild(ORIGIN + i * VW).address.toLowerCase();
}

function makeMockDevice() {
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
  return {
    getAddress: async (path) => root.derivePath(path).address,
    signSerialDigest: async (path, digest) => {
      const signingKey = new ethers.SigningKey(root.derivePath(path).privateKey);
      return signingKey.sign(digest).serialized;
    },
  };
}

function makeShimProvider({ blockNumber, maxAhead, serialRoot }) {
  const iface = new ethers.Interface([
    "function maxHeightAhead() view returns (uint64)",
    "function serialRoot() view returns (bytes32)",
  ]);
  return {
    getBlockNumber: async () => blockNumber,
    call: async ({ data }) => {
      const f = iface.parseTransaction({ data }).name;
      if (f === "maxHeightAhead") return ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [maxAhead]);
      if (f === "serialRoot") return ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [serialRoot]);
      throw new Error("shim: unknown call " + f);
    },
    send: async () => { throw new Error("no RPC in the unit net"); },
  };
}

// ---- V7: the SMP genesis fan ----
// A fake spawner runs the job in-thread: {id,xpub,startIdx,endIdx} -> {root}.
// The SMP fan (sub-chunks) must give the same root as the part-level fan.
const fakeSpawn = async () => {
  let onmessage = null;
  return {
    postMessage: (job) => {
      const stem = HDNodeWallet.fromExtendedKey(job.xpub);
      let level = [];
      const fam = stem.deriveChild(0);
      for (let i = job.startIdx; i < job.endIdx; i++) level.push(merkleLeafHash(fam.deriveChild(job.scheduleOrigin + i * job.validityWindow).address));
      while (level.length > 1) {
        const next = new Array(level.length / 2);
        for (let i = 0; i < level.length; i += 2) next[i / 2] = merkleNodeHash(level[i], level[i + 1]);
        level = next;
      }
      queueMicrotask(() => { counting = true; onmessage({ data: { id: job.id, ok: true, root: level[0] } }); });
    },
    set onmessage(f) { onmessage = f; },
    set onerror(f) {},
    terminate: () => {},
  };
};

test("V7: foldCoordinatorSMP gives the same root as the part fan", async () => {
  const { foldCoordinatorSMP } = await import("../src/fold-coordinator.js");
  const W = 32;
  const part = foldCoordinatorInThread({ xpub: XPUB, width: W, partLeaves: 8, scheduleOrigin: ORIGIN, validityWindow: VW });
  const smp = await foldCoordinatorSMP({ xpub: XPUB, width: W, partLeaves: 8, subSize: 4, cap: 4, spawn: fakeSpawn, scheduleOrigin: ORIGIN, validityWindow: VW });
  assert.equal(smp.root, part.root);
  assert.equal(smp.subRoots.length, W / 4);
  assert.equal(smp.partRoots.length, W / 8);
});

// ---- V8: the parallel proof (the thin slice) ----
// The fan-out returns the part roots. The path needs the part roots (for the
// upper path) and ONE part grid (the target part's local path). This test
// asserts: (a) parallelProof's siblings equal serialProof's, bit for bit;
// (b) parallelProof builds only the target part's grid on the main thread —
// its leafAt count is one part, not the whole width (the thin slice).
//
// The fake spawner answers the PART protocol the coordinator posts:
// {id, xpub, partIndex, partSize} -> {id, ok, root}.
const partSpawn = async () => {
  let onmessage = null;
  return {
    postMessage: (job) => {
      counting = false;                       // a worker's derivations are not the main thread's
      const stem = HDNodeWallet.fromExtendedKey(job.xpub);
      const start = job.partIndex * job.partSize;
      let level = [];
      const fam = stem.deriveChild(0);
      for (let i = start; i < start + job.partSize; i++) level.push(merkleLeafHash(fam.deriveChild(job.scheduleOrigin + i * job.validityWindow).address));
      while (level.length > 1) {
        const next = new Array(level.length / 2);
        for (let i = 0; i < level.length; i += 2) next[i / 2] = merkleNodeHash(level[i], level[i + 1]);
        level = next;
      }
      queueMicrotask(() => { counting = true; onmessage({ data: { id: job.id, ok: true, root: level[0] } }); });
    },
    set onmessage(f) { onmessage = f; },
    set onerror(f) {},
    terminate: () => {},
  };
};

// The spy counts deriveChild only while `counting` is on; the in-thread fake
// spawner is excluded (it stands in for a worker, which would not touch the
// main thread's counter).
let counting = false;

test("V8: parallelProof — same siblings as serialProof, and only the target part is built on the main thread", async () => {
  const { parallelProof } = await import("../src/fold-coordinator.js");
  const W = 32, PART = 8, leafIndex = 11;
  const r = foldCoordinatorInThread({ xpub: XPUB, width: W, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  const lean = makeLeanArtifact({ stemXpub: XPUB, width: W, root: r.root, scheduleOrigin: ORIGIN, validityWindow: VW });
  const serial = serialProof(lean, leafIndex);
  // Count the derivations the MAIN thread makes during parallelProof. The
  // thin slice builds ONE part grid (PART leaves) + the target leaf; the old
  // whole-slice build derived every leaf of the width again.
  // fromExtendedKey returns an HDNodeVoidWallet — spy on ITS prototype.
  const proto = Object.getPrototypeOf(HDNodeWallet.fromExtendedKey(XPUB));
  const orig = proto.deriveChild;
  let derived = 0;
  proto.deriveChild = function (i) { if (counting) derived++; return orig.call(this, i); };
  try {
    counting = true;
    const par = await parallelProof({ spawn: partSpawn, workerUrl: "x", xpub: XPUB, width: W, leafIndex, partLeaves: PART, cap: 4, scheduleOrigin: ORIGIN, validityWindow: VW });
    counting = false;
    assert.deepEqual(par.siblings, serial.siblings);
    assert.equal(par.leafIndex, leafIndex);
    assert.ok(derived <= PART + 2, `parallelProof derived ${derived} leaves on the main thread; expected <= ${PART + 2} (one part)`);
  } finally {
    counting = false;
    proto.deriveChild = orig;
  }
});
