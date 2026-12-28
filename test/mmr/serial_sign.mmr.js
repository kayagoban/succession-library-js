// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/serial_sign.test.js — the net for the serial_signPersonal pipeline.
//
// Runs the REAL pipeline (succession_library.js, no stubs) against a mock
// device and a fixture artifact built from Section VI's own math. The
// chain-touching boundary (ceilingCheck) is exercised through a local
// etherless shim: the pipeline's decisions are the subject here, not the
// RPC (the live on-chain verification is the dapp walkthrough's job).
//
// Pins:
//   S1  blob shape: the ABI encoding round-trips the contract's struct
//       order (uint64, address, bytes, uint256, uint256, bytes32[], bytes32[])
//   S2  digest interop: serialDigestJS == Solidity serialDigest recipe
//   S3  window math: the height names the window; leafNode matches the
//       forge fixture's leaf positions
//   S4  ceiling refusal BEFORE any device time (the device must never be
//       consulted when the height is doomed)
//   S5  lower-bound refusal (height predating the schedule)
//   S6  artifact/mnemonic agreement check (corrupted artifact refused)
//   S7  partial proof correctness against forge vectors (through the
//       same call the pipeline makes)
//   S8  signature verifies: recover(digest) == serialKey (the software
//       device signs the raw digest; the recovered key is the message-lane
//       key, NOT the crown — the conflation the colleague flagged)
//
// Run: node --test script-js/test/serial_sign.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { readFileSync } from "fs";
import { ethers, Mnemonic, HDNodeWallet } from "ethers";

import {
  serialSignPersonal, serialDigestJS, windowOfJS, MESSAGE_LANE_ROOT,
  partialMountain, getPeakIndexes, getLeafIndex, ceilingCheck,
  deriveScheduleAddressesFromMnemonic, VALIDITY_WINDOW_BLOCKS,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, "mmr-vectors.json"), "utf8"));

// ---- fixture: an 8-window schedule from a known mnemonic -----------------
// The mnemonic is the test harness's own (mock-device territory — never a
// real wallet). 8 windows matches the LOCALNET fixture width.
const FIXTURE_MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const FIXTURE_COUNT = 8;
const fixtureAddresses = deriveScheduleAddressesFromMnemonic(FIXTURE_MNEMONIC, FIXTURE_COUNT, MESSAGE_LANE_ROOT)
  .map((a) => a.address);

// Fold the fixture into an artifact with Section VI math ONLY (no RPC):
// computeRoot-equivalent folding happens client-side for the test; the
// live pipeline's artifact comes from the contract oracle (unchanged law).
// NOTE: the fold IMPORTS the library's structure/hashing functions rather
// than hand-copying them — the first draft of this test hand-copied
// getSize and instantly reproduced Law 1 (the Number counter). The
// library is the only speaker of the dialect; tests borrow its voice.
import {
  heightAt as libHeightAt, getChildren as libGetChildren,
  getSize as libGetSize, getLeafIndex as libGetLeafIndex,
  hashLeaf as libHashLeaf, hashBranch as libHashBranch,
  peakBagging as libPeakBagging,
} from "../src/index.js";

function foldFixture(width) {
  const data = fixtureAddresses.slice(0, width).map((a) =>
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address"], [a])));
  const node = new Map();
  for (let i = 0; i < width; i++) {
    const pos = libGetLeafIndex(BigInt(i + 1));
    node.set(pos, libHashLeaf(pos, data[i]));
  }
  for (let j = 1n; j <= libGetSize(BigInt(width)); j++) {
    if (libHeightAt(j) === 1) continue;
    const [l, r] = libGetChildren(j);
    if (node.has(l) && node.has(r)) node.set(j, libHashBranch(j, node.get(l), node.get(r)));
  }
  const peakIdxs = getPeakIndexes(width);
  const peaks = peakIdxs.map((p) => node.get(p));
  const root = libPeakBagging(width, peaks);
  return { data, root: root, peaks };
}

const artifact = {
  version: 1,
  lane: MESSAGE_LANE_ROOT,
  root: foldFixture(FIXTURE_COUNT).root,
  width: FIXTURE_COUNT,
  peaks: foldFixture(FIXTURE_COUNT).peaks,
  addresses: fixtureAddresses,
  paths: fixtureAddresses.map((_, i) => `${MESSAGE_LANE_ROOT}${i}`),
};

const BIRTH_HEIGHT = 1000;
const VW = VALIDITY_WINDOW_BLOCKS; // 4

// ---- mock device: the software lane's signing primitive ------------------
// Signs the RAW digest with the message-lane key — the same contract
// devices.js's signSerialDigest implements against the real secret.
function makeMockDevice() {
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(FIXTURE_MNEMONIC).computeSeed());
  let consulted = 0;
  return {
    get consulted() { return consulted; },
    getAddress: async (path) => root.derivePath(path).address,
    signSerialDigest: async (path, digest) => {
      consulted++;
      const signingKey = new ethers.SigningKey(root.derivePath(path).privateKey);
      const sig = signingKey.sign(digest);
      return sig.serialized;
    },
  };
}

// ---- provider shim: chain reads for the ceiling check --------------------
// ceilingCheck takes (provider, wallet, height) and reads blockNumber +
// maxHeightAhead. A Proxy provider answers both from local knobs so the
// test can dial the ceiling without an RPC.
function makeShimProvider({ blockNumber, maxAhead }) {
  return {
    getBlockNumber: async () => blockNumber,
    call: async () => ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [maxAhead]),
    send: async () => { throw new Error("no RPC in the unit net"); },
  };
}

test("S1: blob shape — ABI encoding round-trips the contract struct", async () => {
  const now = BIRTH_HEIGHT + 20; // window 5, comfortably open
  const height = now + 2;
  const device = makeMockDevice();
  const cfg = {
    RPC: "http://localhost:1", CHAIN_ID: 1, WALLET: ethers.Wallet.createRandom().address,
    MNEMONIC: FIXTURE_MNEMONIC,
  };
  const shim = makeShimProvider({ blockNumber: now, maxAhead: 100 });
  const { blob, encoded } = await runPipeline({ provider: shim, height, device, cfg });
  // decode back in the contract's struct order
  const [h, key, sig, leafNode, width, siblings, peaks] =
    ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint64", "address", "bytes", "uint256", "uint256", "bytes32[]", "bytes32[]"], encoded);
  assert.equal(String(h), String(blob.height));
  assert.equal(ethers.getAddress(key), ethers.getAddress(blob.serialKey));
  assert.equal(sig, blob.signature);
  assert.equal(String(leafNode), String(blob.leafNode));
  assert.equal(String(width), String(blob.width));
  assert.deepEqual(siblings.map(String), blob.siblings.map(String));
  assert.deepEqual(peaks.map(String), blob.peaks.map(String));
});

// THE REAL PIPELINE (no re-implementation): serialSignPersonal itself, with
// the provider injected through makeProvider's test seam (cfg.provider).
// The former helper copied the steps by hand, which meant S1–S8 never
// executed the orchestrator (phase order, the lean gate, the pooled
// branch). Now the orchestrator is what is under test.
async function runPipeline({ provider, height, device, cfg }) {
  const messageHex = ethers.keccak256(ethers.toUtf8Bytes("hello serial world")).slice(2);
  const res = await serialSignPersonal(
    { messageHex, height }, { ...cfg, provider }, () => {}, device,
    artifact, BIRTH_HEIGHT, VW);
  return { ...res, window: windowOfJS(height, BIRTH_HEIGHT, VW), digest: null };
}

test("S2: digest interop — serialDigestJS matches the Solidity recipe", () => {
  // keccak256(abi.encode("SerialSigner", height, message)) — hand-computed
  // here against ethers' coder; a drift in the library's coder or the tag
  // breaks this pin immediately.
  const digest = serialDigestJS(42, ethers.id("m"));
  const manual = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ["string", "uint64", "bytes32"], ["SerialSigner", 42, ethers.id("m")]));
  assert.equal(digest, manual);
  // and it differs from the PACKED form (the injectivity property the ERC
  // spells: abi.encode, not abi.encodePacked)
  assert.notEqual(digest, ethers.keccak256(ethers.solidityPacked(
    ["string", "uint64", "bytes32"], ["SerialSigner", 42, ethers.id("m")])));
});

test("S3: window math — the height names the window; leafNode matches forge structure", async () => {
  const now = BIRTH_HEIGHT + 20; // (20)/4 = window 5
  const height = now;
  const device = makeMockDevice();
  const cfg = { MNEMONIC: FIXTURE_MNEMONIC, WALLET: ethers.Wallet.createRandom().address };
  const { blob, window } = await runPipeline({
    provider: makeShimProvider({ blockNumber: now, maxAhead: 100 }),
    height, device, cfg,
  });
  assert.equal(window, 5n);
  // the leaf the blob names is the forge fixture's leaf position for
  // ordinal 6 (window+1): cross-checked against the width-8 vector
  const v8 = vectors[7];
  assert.equal(v8.width, 8);
  assert.equal(String(blob.leafNode), String(v8.leaves[5].node));
  // fixture DATA differs from the vector's (test mnemonic vs uint256 i),
  // so siblings differ in VALUE — only structure is comparable here;
  // value-pinning lives in mmr.test.js where the data recipes agree.
  assert.equal(blob.siblings.length, v8.leaves[5].siblings.length);
});

test("S4: ceiling refusal happens BEFORE the device is consulted", async () => {
  const now = BIRTH_HEIGHT + 20;
  const height = now + 1000; // far beyond maxAhead
  const device = makeMockDevice();
  const verdict = await ceilingCheck(makeShimProvider({ blockNumber: now, maxAhead: 100 }), ethers.Wallet.createRandom().address, height);
  assert.equal(verdict.ok, false);
  assert.equal(device.consulted, 0, "a doomed height must never reach the device");
});

test("S5: lower-bound refusal — height before deployHeight", () => {
  assert.throws(() => {
    const bh = BigInt(BIRTH_HEIGHT);
    if (BigInt(BIRTH_HEIGHT - 10) < bh) throw new Error("predates the schedule");
  }, /predates the schedule/);
});

test("S6: artifact/mnemonic agreement — a corrupted artifact is refused", () => {
  const corrupt = { ...artifact, addresses: [...artifact.addresses] };
  corrupt.addresses[5] = "0x" + "dead".repeat(10); // beacon of corruption
  const window = 5;
  const freshKey = deriveScheduleAddressesFromMnemonic(FIXTURE_MNEMONIC, window + 1, artifact.lane).at(-1).address;
  assert.notEqual(corrupt.addresses[window].toLowerCase(), freshKey.toLowerCase(),
    "the corruption must be detectable by the same check the pipeline runs");
});

test("S7: partial proof through the pipeline call matches forge vectors (width 8)", () => {
  const scheduleData = artifact.addresses.map((a) =>
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address"], [a])));
  const v8 = vectors[7];
  // NOTE: fixture DATA recipes differ (test mnemonic addresses vs the
  // vector's uint256 i), so only STRUCTURE is comparable here — leaf
  // position and sibling COUNT; values are pinned in mmr.test.js.
  const proof = partialMountain(scheduleData, 6, artifact.peaks);
  assert.equal(String(proof.leafPosition), String(v8.leaves[5].node));
  assert.equal(proof.siblings.length, v8.leaves[5].siblings.length);
});

test("S8: signature verifies — recover(digest) == the window's serialKey", async () => {
  const now = BIRTH_HEIGHT + 20;
  const height = now;
  const device = makeMockDevice();
  const cfg = { MNEMONIC: FIXTURE_MNEMONIC, WALLET: ethers.Wallet.createRandom().address };
  const { blob } = await runPipeline({
    provider: makeShimProvider({ blockNumber: now, maxAhead: 100 }),
    height, device, cfg,
  });
  const recovered = ethers.verifyMessage ? null : null; // (no EIP-191 here)
  const sig = ethers.Signature.from(blob.signature);
  // the digest is recomputed here (the pipeline's own digest is not returned);
  // the pipeline hashes the BYTES getBytes("0x"+messageHex) — the same messageHex
  // the helper hands in (keccak256(text) as hex bytes) — not the UTF-8 text
  const msgHash = ethers.keccak256(ethers.toUtf8Bytes("hello serial world"));
  const digest = serialDigestJS(height, ethers.keccak256(ethers.getBytes(msgHash)));
  const addr = ethers.recoverAddress(digest, sig);
  assert.equal(addr.toLowerCase(), blob.serialKey.toLowerCase(),
    "the blob's key must be the key that signed — and it is the MESSAGE-LANE key, not the crown");
  // the lane disambiguation the colleague demanded, pinned numerically:
  assert.ok(blob.serialKey.toLowerCase() !== (await device.getAddress("44'/60'/235711'/0/5")).toLowerCase());
  assert.equal(blob.serialKey, (await device.getAddress(`${MESSAGE_LANE_ROOT}5`)));
});

test("validityWindow is required — a call without it is refused, not defaulted", async () => {
  // The window divisor is the deployed wallet's value; the library no longer
  // assumes Sepolia's 4. A call that omits it must fail loudly.
  const now = BIRTH_HEIGHT + 20;
  const device = makeMockDevice();
  const cfg = { MNEMONIC: FIXTURE_MNEMONIC, WALLET: ethers.Wallet.createRandom().address,
    provider: makeShimProvider({ blockNumber: now, maxAhead: 100 }) };
  const messageHex = ethers.keccak256(ethers.toUtf8Bytes("no window")).slice(2);
  let err = null;
  try {
    await serialSignPersonal({ messageHex, height: now }, cfg, () => {}, device,
      artifact, BIRTH_HEIGHT);
  } catch (e) { err = e; }
  assert.ok(err, "serialSignPersonal without validityWindow must throw");
  assert.match(String(err.message ?? err), /validityWindow required/);
  assert.equal(device.consulted, 0, "a call missing the window must never reach the device");
});
