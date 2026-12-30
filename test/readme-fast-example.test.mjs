// Runs the README's "fast pipeline" and "pooled fast proof" examples end to
// end, with a real worker pool (nodeWorkerSpawner + the README's worker file).
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  xpubForLane, nodeWorkerSpawner, mineXpubFast, serialSignPersonalFast,
  makeProofBuilderFast, serialProof, serialProofFast,
} from "../src/index.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const xpub = xpubForLane(MNEMONIC);
const spawn = nodeWorkerSpawner(new URL("./chunk-worker.mjs", import.meta.url));
const DEPLOY_HEIGHT = 1000;
const VW = VALIDITY_WINDOW_BLOCKS;
const HEIGHT = DEPLOY_HEIGHT + 2 * VW + 1;

// 1. Genesis: the fast pipeline example.
const lean = await mineXpubFast({ xpub, width: 4096, spawn, cap: 8, scheduleOrigin: DEPLOY_HEIGHT, validityWindow: VW });
console.log("genesis:", lean.kind, "width", lean.width, "partRoots", lean.partRoots.length);

// 2. Sign: the fast pipeline example (no buildProof → proofBuilderFast in-thread).
const seedRoot = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const DEVICE = {
  getAddress: async (path) => seedRoot.derivePath(path).address,
  signSerialDigest: async (path, digest) =>
    new ethers.SigningKey(seedRoot.derivePath(path).privateKey).sign(digest).serialized,
};
const iface = new ethers.Interface([
  "function serialRoot() view returns (bytes32)",
  "function maxHeightAhead() view returns (uint64)",
]);
const provider = {
  getBlockNumber: async () => HEIGHT,
  call: async ({ data }) => {
    if (data.slice(0, 10) === iface.getFunction("serialRoot").selector) return lean.root;
    return ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [50400]);
  },
  send: async () => { throw new Error("no RPC"); },
};
const cfg = { WALLET: "0x" + "22".repeat(20), provider, MNEMONIC };
const pc = { messageHex: "68656c6c6f", height: HEIGHT };
const log = () => {};

let t = Date.now();
const fast1 = await serialSignPersonalFast(pc, cfg, log, DEVICE, lean, DEPLOY_HEIGHT, VW);
console.log("fast sign (in-thread proof):", Date.now() - t, "ms  siblings", fast1.blob.siblings.length);

// 3. The pooled fast proof example.
const buildProof = makeProofBuilderFast({ spawn, cap: 8, fineSplit: 8 });
t = Date.now();
const fast2 = await serialSignPersonalFast(pc, cfg, log, DEVICE, lean, DEPLOY_HEIGHT, VW, buildProof);
console.log("fast sign (pooled, fineSplit 8):", Date.now() - t, "ms  siblings", fast2.blob.siblings.length);

assert.equal(fast2.encoded, fast1.encoded, "pooled proof equals the in-thread proof");
const slow = await serialSignPersonalFast(pc, cfg, log, DEVICE, lean, DEPLOY_HEIGHT, VW, serialProof);
assert.equal(slow.encoded, fast1.encoded, "slow proof equals the fast proof");
console.log("README fast-pipeline examples: identical blobs ✓");
