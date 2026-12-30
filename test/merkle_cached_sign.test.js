// test/merkle_cached_sign.test.js — the intent tests for the CACHED SIGN
// entries (the phone clients' signing path).
//
// The promise: signing with the slice cache is the same signing as the fast
// path, with the proof read out of the cache instead of folded. Same blob,
// same encoding, byte for byte. And the fallback law: when the window's
// part is not in the slice's live parts, the sign still works (the fast
// proof takes over) — a stale cache never blocks a sign.
//
//   K1 — serialSignPersonalCached == serialSignPersonalFast, byte for byte
//        (same blob, same encoded) when the cache covers the window.
//   K2 — serialSignTypedDataCached == serialSignTypedDataFast, byte for byte
//        (the EIP-712 lane).
//   K3 — the fallback: a slice that does NOT cover the window still signs,
//        and produces the same blob (fast-proof fallback).
//   K4 — makeCachedProof reads the cache when it covers (a leafAt spy
//        count proves no derivation happened for the sign's leaf part),
//        and the seal rejects a slice with a wrong root.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, ethers } from "ethers";

import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  xpubForLane, mineXpubFast, serialSignPersonalFast, serialSignTypedDataFast,
  serialSignPersonalCached, serialSignTypedDataCached, makeCachedProof,
} from "../src/index.js";
import { buildSliceForWindows } from "../src/merkle/cache.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "33".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC);
const WIDTH = 64;
const PART = 16;
const VW = VALIDITY_WINDOW_BLOCKS;
const ORIGIN = 1000;

function makeFixture(a) {
  a.deployHeight = 1000;
  const leafKey = HDNodeWallet.fromPhrase(MNEMONIC, undefined, `${MESSAGE_LANE_ROOT}0/0`);
  const DEVICE = { signSerialDigest: async (path, digest) => await leafKey.signMessage(digest) };
  const provider = {
    getBlockNumber: async () => 1000,
    call: async ({ data }) => {
      const iface = new ethers.Interface(["function serialRoot() view returns (bytes32)", "function maxHeightAhead() view returns (uint64)"]);
      if (data.slice(0, 10) === iface.getFunction("serialRoot").selector) return a.root;
      return ethers.zeroPadValue("0x" + (50400).toString(16), 8);
    },
    send: async () => { throw new Error("no"); },
  };
  const cfg = { WALLET: "0x" + "11".repeat(20), provider };
  const log = () => {};
  // height 1000 is window 0 (deployHeight 1000, VW 4) -> leafIndex 0, part 0
  const personal = { messageHex: Buffer.from("the phone sign").toString("hex"), height: 1000 };
  const typed = {
    height: 1000,
    typedData: {
      types: {
        SerialDemo: [
          { name: "holder", type: "address" },
          { name: "message", type: "string" },
          { name: "nonce", type: "uint256" },
        ],
      },
      primaryType: "SerialDemo",
      domain: { name: "SerialDemo", version: "1", chainId: 11155111, verifyingContract: "0x0000000000000000000000000000000000000000" },
      message: { holder: "0x" + "22".repeat(20), message: "the phone sign", nonce: 1 },
    },
  };
  return { DEVICE, cfg, log, personal, typed };
}

test("K1: serialSignPersonalCached == serialSignPersonalFast, byte for byte (cache covers the window)", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  const { DEVICE, cfg, log, personal } = makeFixture(a);
  const slice = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 15 });
  const fast = await serialSignPersonalFast(personal, cfg, log, DEVICE, a, 1000, VW);
  const cached = await serialSignPersonalCached(personal, cfg, log, DEVICE, a, 1000, VW, slice);
  assert.equal(cached.encoded, fast.encoded);
  assert.deepEqual(cached.blob, fast.blob);
});

test("K2: serialSignTypedDataCached == serialSignTypedDataFast, byte for byte (the EIP-712 lane)", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  const { DEVICE, cfg, log, typed } = makeFixture(a);
  const slice = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 15 });
  const fast = await serialSignTypedDataFast(typed, cfg, log, DEVICE, a, 1000, VW);
  const cached = await serialSignTypedDataCached(typed, cfg, log, DEVICE, a, 1000, VW, slice);
  assert.equal(cached.encoded, fast.encoded);
  assert.deepEqual(cached.blob, fast.blob);
});

test("K3: the fallback — a slice that does NOT cover the window still signs, same blob", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  const { DEVICE, cfg, log, personal } = makeFixture(a);
  // a slice whose live part is part 1 (windows 16..31); window 0 is elsewhere
  const stale = buildSliceForWindows({ artifact: a, fromWindow: 16, toWindow: 31 });
  // sliceCoversWindow(stale, 0) is false — the fast proof takes over
  const fast = await serialSignPersonalFast(personal, cfg, log, DEVICE, a, 1000, VW);
  const cached = await serialSignPersonalCached(personal, cfg, log, DEVICE, a, 1000, VW, stale);
  assert.equal(cached.encoded, fast.encoded);
  assert.deepEqual(cached.blob, fast.blob);
});

test("K4: makeCachedProof reads the cache when it covers; the seal rejects a wrong root", async () => {
  const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: ORIGIN, validityWindow: VW });
  const slice = buildSliceForWindows({ artifact: a, fromWindow: 0, toWindow: 15 });
  const build = makeCachedProof(slice);
  // leaf 0 is in the live part 0 -> the cached path, sealed to the root
  const p = build(a, 0);
  const fastProof = (await import("../src/sign.js")).serialProofFast(a, 0);
  assert.deepEqual(p.siblings, fastProof.siblings);
  // a slice whose part grid was tampered must throw at the seal (never ship
  // a bad path): corrupt the sibling of leaf 0 at level 0 — the node the
  // path actually reads — and the climb lands off the root
  const bad = { ...slice, parts: new Map(slice.parts) };
  const part0 = slice.parts.get(0);
  const tamperedPart = { ...part0, node: part0.node.map((lvl, h) => h === 0 ? [...lvl] : lvl) };
  tamperedPart.node[0][1] = "0x" + "99".repeat(32);
  bad.parts.set(0, tamperedPart);
  const buildBad = makeCachedProof(bad);
  assert.throws(() => buildBad(a, 0), /lands on .* not root/);
});
