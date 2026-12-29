// bench-fast-pipeline.mjs — the FULL fast pipeline at one width, every
// stage timed, plus the end-to-end sign.
//
// Run: node bench-fast-pipeline.mjs [width] [fineSplit]
//      node bench-fast-pipeline.mjs 2097152 8
//
// Stages:
//   1. genesis      mineXpubFast (foldCoordinator, pool of cap workers)
//   2. artifact     makeLeanArtifactFast (the record + partRoots)
//   3. proof        serialProofFast (in-thread, thin slice)
//   4. proof        parallelProofFast fineSplit=8 (pooled sub-blocks)
//   5. sign         serialSignPersonalFast, pooled proof, incl. predict
//                   anchor/ceiling/window/key/digest/device/blob
//
// The sign is run three times: once for the cold path, then two warm runs
// (the pool is spawned per proof today, so warm means Node JIT, not workers).

import { appendFileSync } from "node:fs";
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  xpubForLane, mineXpubFast, makeLeanArtifactFast,
  serialProofFast, nodeWorkerSpawner, serialSignPersonalFast,
  makeProofBuilderFast, serialDigestJS,
} from "./src/index.js";

const MNEMONIC = "test test test test test test test test test test test junk";
const XPUB = xpubForLane(MNEMONIC);
const W = Number(process.argv[2] ?? 2097152);
const FS = Number(process.argv[3] ?? 8);
const CAP = 8;
const partLeaves = 2048;
const workerURL = new URL("./bench-part-worker.mjs", import.meta.url);

const lines = [];
const rec = (l) => { console.log(l); lines.push(l); };
const s = (ms) => (ms / 1000).toFixed(2) + " s";

rec(`# bench-fast-pipeline ${new Date().toISOString()}`);
rec(`# W=${W} parts=${W / partLeaves} fineSplit=${FS} cap=${CAP} cores=${(await import("node:os")).cpus().length}`);

// ---- 1. genesis (the fast mine) -------------------------------------------
const spawnMine = nodeWorkerSpawner(workerURL);
let t0 = performance.now();
const lean = await mineXpubFast({ xpub: XPUB, width: W, partLeaves, cap: CAP, spawn: spawnMine });
let t1 = performance.now();
rec(`1. genesis   mineXpubFast (pool of ${CAP})       ${s(t1 - t0)}   root=${lean.root.slice(0, 14)}…  partRoots=${lean.partRoots.length}`);

// ---- 2. artifact ----------------------------------------------------------
const lean2 = makeLeanArtifactFast({
  stemXpub: XPUB, width: lean.width, root: lean.root,
  partSize: lean.partSize, partRoots: lean.partRoots,
});
rec(`2. artifact  makeLeanArtifactFast                 ${(JSON.stringify(lean2).length / 1024).toFixed(1)} KB  (partSize=${lean2.partSize})`);

// ---- 3. proof: in-thread thin slice --------------------------------------
const leafIndex = 1234;
t0 = performance.now();
const pf = serialProofFast(lean, leafIndex);
t1 = performance.now();
rec(`3. proof     serialProofFast (in-thread)          ${s(t1 - t0)}   siblings=${pf.siblings.length}`);

// ---- 4. proof: pooled fine-split ----------------------------------------
const spawn = nodeWorkerSpawner(workerURL);
t0 = performance.now();
const pp = await import("./src/fold-coordinator.js").then((m) => m.parallelProofFast({
  xpub: XPUB, width: W, leafIndex, partLeaves, partRoots: lean.partRoots, root: lean.root,
  fineSplit: FS, spawn, cap: FS,
}));
t1 = performance.now();
rec(`4. proof     parallelProofFast fineSplit=${FS}        ${s(t1 - t0)}   siblings=${pp.siblings.length}`);
if (JSON.stringify(pp.siblings) !== JSON.stringify(pf.siblings)) throw new Error("fine-split siblings differ from thin slice");

// ---- 5. sign: the full pipeline, pooled proof ----------------------------
const seedRoot = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const DEVICE = {
  getAddress: async (path) => seedRoot.derivePath(path).address,
  signSerialDigest: async (path, digest) =>
    new ethers.SigningKey(seedRoot.derivePath(path).privateKey).sign(digest).serialized,
};
const DEPLOY = 1000;
const VW = VALIDITY_WINDOW_BLOCKS;
const HEIGHT = DEPLOY + 2 * VW + 1;                 // window 2 → leafIndex 2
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
const buildProof = makeProofBuilderFast({ spawn: nodeWorkerSpawner(workerURL), cap: FS, fineSplit: FS });

for (const run of ["cold", "warm1", "warm2"]) {
  t0 = performance.now();
  const { blob } = await serialSignPersonalFast(pc, cfg, () => {}, DEVICE, lean, DEPLOY, VW, buildProof);
  t1 = performance.now();
  rec(`5. sign      serialSignPersonalFast (pooled) ${run.padEnd(5)}   ${s(t1 - t0)}   leafIndex=${blob.leafIndex}  siblings=${blob.siblings.length}`);
}

// ---- the same sign with the in-thread fast proof -------------------------
t0 = performance.now();
const inThread = await serialSignPersonalFast(pc, cfg, () => {}, DEVICE, lean, DEPLOY, VW);
t1 = performance.now();
rec(`6. sign      serialSignPersonalFast (in-thread)  ${s(t1 - t0)}   leafIndex=${inThread.blob.leafIndex}`);

// ---- reference: the slow proof at this width is ~20+ min — skip, but state -
rec(`# reference: serialProof (whole-tree slice) at W=${W} is O(width) ≈ 20+ min — not run`);

appendFileSync(new URL("./bench-fast-pipeline.out", import.meta.url), lines.join("\n") + "\n");
