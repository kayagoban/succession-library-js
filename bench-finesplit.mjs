// bench-finesplit.mjs — the fine-split proof with a REAL worker pool.
//
// measures parallelProofFast at one width: unsplit (one 2048-leaf fold,
// in-thread) vs fineSplit=8 (8 sub-blocks of 256 on 8 worker threads),
// both sealed against the same root; asserts siblings are identical.
//
// Run: node bench-finesplit.mjs [width] [fineSplit]
import { appendFileSync } from "node:fs";
import { HDNodeWallet } from "ethers";
import { xpubForLane } from "./src/lanes.js";
import { foldCoordinator, parallelProofFast, nodeWorkerSpawner } from "./src/fold-coordinator.js";
import { merkle_partSizeFor } from "./src/merkle/fold.js";

const XPUB = xpubForLane("test test test test test test test test test test test junk");
const W = Number(process.argv[2] ?? 4096);
const FS = Number(process.argv[3] ?? 8);
const partSize = merkle_partSizeFor(W, 2048);

const spawnMine = nodeWorkerSpawner(new URL("./bench-part-worker.mjs", import.meta.url));
let tMine = performance.now();
const mine = await foldCoordinator({ spawn: spawnMine, workerUrl: null, xpub: XPUB, width: W, partLeaves: partSize, cap: 8 });
console.log(`mine (pool of 8) ${((performance.now() - tMine) / 1000).toFixed(1)} s  parts=${mine.partRoots.length}`);
const leafIndex = Math.min(1234, W - 1);
const spawn = nodeWorkerSpawner(new URL("./bench-part-worker.mjs", import.meta.url));

const out = [];
const rec = (l) => { console.log(l); out.push(l); };
rec(`# bench-finesplit ${new Date().toISOString()} W=${W} parts=${W/partSize} leaf=${leafIndex} fineSplit=${FS}`);

let t0 = performance.now();
const base = await parallelProofFast({ xpub: XPUB, width: W, leafIndex, partLeaves: partSize, partRoots: mine.partRoots, root: mine.root });
rec(`unsplit (in-thread, one 2048-leaf fold)   ${((performance.now() - t0) / 1000).toFixed(3)} s  siblings=${base.siblings.length}`);

t0 = performance.now();
const fine = await parallelProofFast({ xpub: XPUB, width: W, leafIndex, partLeaves: partSize, partRoots: mine.partRoots, root: mine.root, fineSplit: FS, spawn, workerUrl: null, cap: FS });
rec(`fineSplit=${FS} (workers: ${FS} x ${partSize / FS}-leaf sub-blocks)   ${((performance.now() - t0) / 1000).toFixed(3)} s  siblings=${fine.siblings.length}`);
if (JSON.stringify(base.siblings) !== JSON.stringify(fine.siblings)) throw new Error("fine-split siblings differ from unsplit");
rec(`siblings identical ✓`);

appendFileSync(new URL("./bench-finesplit.out", import.meta.url), out.join("\n") + "\n");
