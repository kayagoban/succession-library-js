// fast-pipeline.mjs — the fast pipeline, end to end, with a real worker pool.
//
//   genesis:  mineXpubFast          (a worker pool folds the parts; the
//                                    artifact keeps partSize + partRoots)
//   artifact: makeLeanArtifactFast  (stamped onto the artifact the mine returns)
//   proof:    parallelProofFast     (reads the part roots; folds one part,
//                                    split fineSplit ways across workers)
//   sign:     serialSignPersonalFast
//
// No RPC is needed: the fast genesis makes no eth_call (the mine is the
// fold), and the sign's provider only answers serialRoot() and maxHeightAhead().
// Run it:
//
//   node examples/fast-pipeline.mjs
//
// It uses the examples/chunk-worker.mjs worker file and nodeWorkerSpawner.

import { ethers, Mnemonic } from "ethers";
import {
  xpubForLane, nodeWorkerSpawner, mineXpubFast, serialSignPersonalFast,
  makeProofBuilderFast, VALIDITY_WINDOW_BLOCKS, MESSAGE_LANE_ROOT,
} from "succession-library-js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const xpub = xpubForLane(MNEMONIC);
const spawn = nodeWorkerSpawner(new URL("./chunk-worker.mjs", import.meta.url));
const WIDTH = 4096;
const DEPLOY_HEIGHT = 1000;
const VW = VALIDITY_WINDOW_BLOCKS;
const HEIGHT = DEPLOY_HEIGHT + 2 * VW + 1;     // a height in window 2

// 1. Genesis: the fast mine — a worker pool folds the parts; the artifact
//    carries partSize + partRoots (the mine's answers, no extra hashing).
const t0 = Date.now();
const lean = await mineXpubFast({ xpub, width: WIDTH, spawn, cap: 8 });
lean.deployHeight = DEPLOY_HEIGHT;
console.log(`genesis ${Date.now() - t0} ms — width ${lean.width}, partRoots ${lean.partRoots.length}, root ${lean.root}`);

// 2. Sign, in-thread proof: reads the part roots, folds the leaf's part.
const seed = ethers.HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const DEVICE = {
  getAddress: async (path) => seed.derivePath(path).address,
  signSerialDigest: async (path, digest) =>
    new ethers.SigningKey(seed.derivePath(path).privateKey).sign(digest).serialized,
};
const provider = {
  getBlockNumber: async () => HEIGHT,
  call: async ({ data }) => {
    const iface = new ethers.Interface([
      "function serialRoot() view returns (bytes32)",
      "function maxHeightAhead() view returns (uint64)",
    ]);
    if (data.slice(0, 10) === iface.getFunction("serialRoot").selector) return lean.root;
    return ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [50400]);
  },
  send: async () => { throw new Error("no RPC"); },
};
const cfg = { WALLET: "0x" + "22".repeat(20), provider };
const pc = { messageHex: Buffer.from("the fast pipeline").toString("hex"), height: HEIGHT };
const log = () => {};

let t = Date.now();
const fast1 = await serialSignPersonalFast(pc, cfg, log, DEVICE, lean, DEPLOY_HEIGHT, VW);
console.log(`fast sign (in-thread proof) ${Date.now() - t} ms — siblings ${fast1.blob.siblings.length}`);

// 3. The pooled fast proof: the leaf's part split fineSplit ways on workers.
const buildProof = makeProofBuilderFast({ spawn, cap: 8, fineSplit: 8 });
t = Date.now();
const fast2 = await serialSignPersonalFast(pc, cfg, log, DEVICE, lean, DEPLOY_HEIGHT, VW, buildProof);
console.log(`fast sign (pooled, fineSplit 8) ${Date.now() - t} ms — siblings ${fast2.blob.siblings.length}`);

if (fast1.encoded !== fast2.encoded) throw new Error("pooled proof must equal the in-thread proof");
console.log("blob: height", fast1.blob.height, "leafIndex", fast1.blob.leafIndex,
  "width", fast1.blob.width, "serialKey", fast1.blob.serialKey);
