import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, ethers, TypedDataEncoder } from "ethers";
import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS, xpubForLane, mineXpubFast,
  serialSignTypedData, serialSignTypedDataFast, serialDigestJS,
} from "../src/index.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC);
const WIDTH = 64, PART = 16, DEPLOY = 1000, VW = VALIDITY_WINDOW_BLOCKS;
const HEIGHT = DEPLOY + 2 * VW + 1;

const a = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART, scheduleOrigin: DEPLOY, validityWindow: VW });
a.deployHeight = DEPLOY;
const iface = new ethers.Interface(["function serialRoot() view returns (bytes32)", "function maxHeightAhead() view returns (uint64)"]);
const provider = {
  getBlockNumber: async () => HEIGHT,
  call: async ({ data }) => data.slice(0, 10) === iface.getFunction("serialRoot").selector
    ? a.root : ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [50400]),
  send: async () => { throw new Error("no"); },
};
const seedRoot = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const DEVICE = {
  getAddress: async (p) => seedRoot.derivePath(p).address,
  signSerialDigest: async (p, d) => new ethers.SigningKey(seedRoot.derivePath(p).privateKey).sign(d).serialized,
};
const cfg = { WALLET: "0x" + "22".repeat(20), provider, MNEMONIC };
const typedData = {
  types: { Person: [{ name: "name", type: "string" }] },
  primaryType: "Person",
  domain: { name: "E2E", version: "1", chainId: 1 },
  message: { name: "alice" },
};
const pc = { typedData, height: HEIGHT };
const slow = await serialSignTypedData(pc, cfg, () => {}, DEVICE, a, DEPLOY, VW);
const fast = await serialSignTypedDataFast(pc, cfg, () => {}, DEVICE, a, DEPLOY, VW);
assert.equal(fast.blob.leafIndex, slow.blob.leafIndex);
assert.deepEqual(fast.blob.siblings, slow.blob.siblings);
assert.equal(fast.encoded, slow.encoded);
// digest binds the typed hash
const digest = serialDigestJS(HEIGHT, TypedDataEncoder.hash(typedData.domain, typedData.types, typedData.message));
assert.equal(ethers.recoverAddress(digest, fast.blob.signature).toLowerCase(), fast.blob.serialKey.toLowerCase());
console.log("typed-data: fast == slow, signature recovers to serialKey ✓");
