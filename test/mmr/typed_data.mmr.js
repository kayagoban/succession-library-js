// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/typed_data.test.js — the net for the serial_signTypedData seam.
//
// The typed lane adds ONE piece to the serial pipeline: an EIP-712 digest
// computed by the WALLET from the payload a dapp already sends to
// eth_signTypedData_v4. Everything after it is the existing pipeline —
// serialDigestJS(height, thatBytes32) is message-agnostic.
//
// These pins prove the seam BEFORE the caller exists (the first commit on
// the typed_data branch is tests):
//
//   T1  the seam composes: serialDigestJS(height, TypedDataEncoder.hash(...))
//       equals the hand-built keccak256(abi.encode("SerialSigner", h, typedHash)).
//       Passes against today's code — the claim is "the pipeline is
//       message-agnostic", and this turns it into a fact on the record.
//   T2  the key that speaks for a typed message is the window's message-lane
//       key (not the crown), recovered from the serial digest — the typed
//       twin of serial_sign.test.js's S8.
//   T3  the composition's two halves are distinct: a different EIP-712
//       domain changes the digest (the domain survives into the serial
//       digest); a different height changes the digest (the height is the
//       serial layer, outside the typed data).
//   T4  the handler itself: serialSignTypedData over the REAL lean pipeline
//       signs serialDigest(height, EIP-712 hash) — the recovered key is the
//       blob's serialKey (the window's key).
//   T5  the two names, one pipeline: serialSignTypedData and
//       serialSignPersonal at the same height select the same key and the
//       same proof; only the digest signed differs.
//
// The typed-data domain and struct are the demo's own (fixed, obvious):
//   domain: { name: "Succession Serial Demo", version: "1", chainId, verifyingContract }
//   types:  SerialDemo(address holder, string message, uint256 nonce)
//
// Run: node --test script-js/test/typed_data.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, ethers, SigningKey, TypedDataEncoder } from "ethers";

import {
  serialDigestJS, MESSAGE_LANE_ROOT,
  deriveScheduleAddressesFromMnemonic,
  serialSignTypedData, serialSignPersonal,
  serialProof,
  xpubForLane, peakBagging,
} from "../src/index.js";
import {
  getPeakIndexes, heightAt, getLeafIndex, hashLeaf, hashBranch, getSize, getChildren,
} from "../src/index.js";

// ---- the fixed demo domain + struct --------------------------------------
const DOMAIN = {
  name: "Succession Serial Demo",
  version: "1",
  chainId: 11155111, // Sepolia
  verifyingContract: "0x000000000000000000000000000000000000dEaD",
};
const TYPES = {
  SerialDemo: [
    { name: "holder", type: "address" },
    { name: "message", type: "string" },
    { name: "nonce", type: "uint256" },
  ],
};
const MESSAGE = {
  holder: "0x" + "ab".repeat(20),
  message: "the mortality demo",
  nonce: 1,
};

// ---- fixture: the same mnemonic + lane as serial_sign.test.js -----------
const FIXTURE_MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const fixtureAddresses = deriveScheduleAddressesFromMnemonic(FIXTURE_MNEMONIC, 8, MESSAGE_LANE_ROOT)
  .map((a) => a.address);

const HEIGHT = 1020;        // window 5 at deployment 1000, vw 4

test("T1: the seam composes — serialDigestJS over an EIP-712 hash is the contract recipe", () => {
  const typedHash = TypedDataEncoder.hash(DOMAIN, TYPES, MESSAGE);
  const digest = serialDigestJS(HEIGHT, typedHash);
  // hand-built: keccak256(abi.encode("SerialSigner", height, message))
  const manual = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ["string", "uint64", "bytes32"], ["SerialSigner", HEIGHT, typedHash]));
  assert.equal(digest, manual,
    "the typed data's EIP-712 digest plugs into serialDigestJS unchanged");
  // and the typed digest is not a plain message hash — the composition is
  // genuinely two layers (EIP-712 inside, SerialSigner outside)
  const plain = ethers.keccak256(ethers.toUtf8Bytes(MESSAGE.message));
  assert.notEqual(typedHash, plain);
  assert.notEqual(digest, serialDigestJS(HEIGHT, plain));
});

test("T2: the typed message is signed by the window's message-lane key, not the crown", async () => {
  const window = 5; // (1020 - 1000) / 4
  const windowKeyPath = `${MESSAGE_LANE_ROOT}${window}`;
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(FIXTURE_MNEMONIC).computeSeed());
  const typedHash = TypedDataEncoder.hash(DOMAIN, TYPES, MESSAGE);
  const digest = serialDigestJS(HEIGHT, typedHash);
  const sig = new SigningKey(root.derivePath(windowKeyPath).privateKey).sign(digest);

  const recovered = ethers.recoverAddress(digest, ethers.Signature.from(sig.serialized));
  const windowKey = fixtureAddresses[window];
  assert.equal(recovered.toLowerCase(), windowKey.toLowerCase(),
    "recovery over the serial digest returns the window's message-lane key");
  // the lane disambiguation: the crown lane key at the same index is NOT it
  const crownKey = root.derivePath(`44'/60'/235711'/0/${window}`).address;
  assert.notEqual(recovered.toLowerCase(), crownKey.toLowerCase(),
    "the crown key never speaks for a typed message");
  // and the recovery is over the SERIAL digest, not over the EIP-712 digest
  // (an ecrecover over the bare typed hash recovers a different address)
  const bare = ethers.recoverAddress(typedHash, ethers.Signature.from(sig.serialized));
  assert.notEqual(bare.toLowerCase(), recovered.toLowerCase(),
    "the signature is over serialDigest(height, typedHash), not the typed hash alone");
});

test("T3: domain and height are distinct layers of the digest", () => {
  const typedHash = TypedDataEncoder.hash(DOMAIN, TYPES, MESSAGE);
  // a different domain (different verifyingContract) changes the typed hash,
  // and therefore the serial digest — the domain survives into the signature
  const otherDomain = { ...DOMAIN, verifyingContract: "0x000000000000000000000000000000000000bEEF" };
  const otherTypedHash = TypedDataEncoder.hash(otherDomain, TYPES, MESSAGE);
  assert.notEqual(otherTypedHash, typedHash, "the EIP-712 domain is part of the typed hash");
  assert.notEqual(serialDigestJS(HEIGHT, otherTypedHash), serialDigestJS(HEIGHT, typedHash),
    "the domain is inside the signed bytes");

  // the same typed data at a different height is a different serial digest —
  // the height is the serial layer, outside the typed data
  assert.notEqual(serialDigestJS(HEIGHT + 1, typedHash), serialDigestJS(HEIGHT, typedHash),
    "the height is the outer layer of the digest");
  assert.equal(serialDigestJS(HEIGHT + 1, typedHash),
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint64", "bytes32"], ["SerialSigner", HEIGHT + 1, typedHash])));
});

// ---- T4/T5: the function itself, through the REAL pipeline ----------------
// A lean artifact (width 32, the same shape parallel_proof.test.js's P5
// uses): the pipeline derives keys from the stem xpub, anchors the lean
// artifact against a shim provider's serialRoot, and proves window 5.
const LN = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const LEAN_ROOT = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(LN).computeSeed());
const LEAN_FAM = HDNodeWallet.fromExtendedKey(
  LEAN_ROOT.derivePath("m/44'/60'/23571113'").extendedKey).deriveChild(0);
const LEAN_W = 32;
const leanLeafAt = (i) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ["address"], [LEAN_FAM.deriveChild(i).address]));
const leanTree = (() => {
  const node = new Map();
  for (let i = 0; i < LEAN_W; i++) {
    const pos = getLeafIndex(BigInt(i + 1));
    node.set(pos, hashLeaf(pos, leanLeafAt(i)));
  }
  for (let j = 1n; j <= getSize(BigInt(LEAN_W)); j++) {
    if (heightAt(j) === 1) continue;
    const [l, r] = getChildren(j);
    if (node.has(l) && node.has(r)) node.set(j, hashBranch(j, node.get(l), node.get(r)));
  }
  const peaks = getPeakIndexes(LEAN_W).map((p) => node.get(p));
  return { peaks, root: peakBagging(LEAN_W, peaks) };
})();
const LEAN_ARTIFACT = {
  version: 1, kind: "lean", lane: MESSAGE_LANE_ROOT,
  stemXpub: xpubForLane(LN, MESSAGE_LANE_ROOT), width: LEAN_W,
  peaks: leanTree.peaks, root: leanTree.root, deployHeight: 1000,
};
function leanShim(blockNumber, maxAhead) {
  const rootIface = new ethers.Interface(["function serialRoot() view returns (bytes32)"]);
  const maxIface = new ethers.Interface(["function maxHeightAhead() view returns (uint64)"]);
  return {
    getBlockNumber: async () => blockNumber,
    call: async ({ data }) => {
      if (data === rootIface.encodeFunctionData("serialRoot", []))
        return ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [LEAN_ARTIFACT.root]);
      if (data === maxIface.encodeFunctionData("maxHeightAhead", []))
        return ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [maxAhead]);
      throw new Error("typed shim: unexpected call " + String(data).slice(0, 10));
    },
  };
}
function leanDevice() {
  return {
    signSerialDigest: async (path, digest) =>
      new ethers.SigningKey(LEAN_ROOT.derivePath(path).privateKey).sign(digest).serialized,
  };
}
const LEAN_BIRTH = 1000, LEAN_VW = 4;
const LEAN_NOW = LEAN_BIRTH + 20;      // window 5 open
const LEAN_HEIGHT = LEAN_NOW + 2;      // ceiling ok with maxAhead 100
const LEAN_WALLET = ethers.Wallet.createRandom().address;
const leanCfg = { RPC: "http://localhost:1", CHAIN_ID: 1, WALLET: LEAN_WALLET,
  MNEMONIC: LN, provider: leanShim(LEAN_NOW, 100) };

test("T4: the handler's digest equals T1's seam (the pipeline signs the typed digest)", async () => {
  const typedHash = TypedDataEncoder.hash(DOMAIN, TYPES, MESSAGE);
  const expectedDigest = serialDigestJS(LEAN_HEIGHT, typedHash);
  const pc = { typedData: { types: TYPES, primaryType: "SerialDemo", domain: DOMAIN, message: MESSAGE }, height: LEAN_HEIGHT };
  const { blob } = await serialSignTypedData(pc, leanCfg, () => {}, leanDevice(), LEAN_ARTIFACT, LEAN_BIRTH, LEAN_VW);
  // recovery over the seam digest must be the blob's serialKey (the window's key)
  const sig = ethers.Signature.from(blob.signature);
  const recovered = ethers.recoverAddress(expectedDigest, sig);
  assert.equal(recovered.toLowerCase(), blob.serialKey.toLowerCase(),
    "the signed digest is serialDigest(height, EIP-712 hash) — T1's seam, hit by the handler");
  assert.equal(blob.height, LEAN_HEIGHT);
  assert.equal(String(blob.width), String(LEAN_W));
  // the window's key: window 5 -> leaf index 5 of the lane
  assert.equal(blob.serialKey.toLowerCase(), LEAN_FAM.deriveChild(5).address.toLowerCase());
});

test("T5: serialSignTypedData and serialSignPersonal are one pipeline under two names", async () => {
  const typedHash = TypedDataEncoder.hash(DOMAIN, TYPES, MESSAGE);
  const typed = await serialSignTypedData(
    { typedData: { types: TYPES, primaryType: "SerialDemo", domain: DOMAIN, message: MESSAGE }, height: LEAN_HEIGHT },
    leanCfg, () => {}, leanDevice(), LEAN_ARTIFACT, LEAN_BIRTH, LEAN_VW);
  const personal = await serialSignPersonal(
    { messageHex: ethers.hexlify(ethers.toUtf8Bytes("same window, different digest")).slice(2), height: LEAN_HEIGHT },
    leanCfg, () => {}, leanDevice(), LEAN_ARTIFACT, LEAN_BIRTH, LEAN_VW);
  // same height → same window → same key, same proof; only the digest signed differs
  assert.deepEqual(typed.blob.siblings.map(String), personal.blob.siblings.map(String),
    "same window, same proof — one pipeline under two names");
  assert.equal(typed.blob.serialKey.toLowerCase(), personal.blob.serialKey.toLowerCase());
  assert.equal(typed.blob.leafNode, personal.blob.leafNode);
  assert.notEqual(typed.blob.signature, personal.blob.signature,
    "different messages → different digests → different signatures");
});
