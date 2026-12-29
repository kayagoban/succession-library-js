// bench-vanilla-proof.mjs — the vanilla signing proof benchmark, old vs new.
//
// Both the ORIGINAL functions (serialProof, parallelProof — the whole-tree
// slice / fan-out) and the NEW ones (serialProofFast, parallelProofFast —
// the thin slice, reading the artifact's part roots) run against the SAME
// artifact, so the pair measures the change and nothing else.
//
// Run: node bench-vanilla-proof.mjs [width ...]     e.g. 4096 8192 16384
// Appends to bench-vanilla-proof.out.

import { appendFileSync } from "node:fs";
import { HDNodeWallet } from "ethers";
import { xpubForLane } from "./src/lanes.js";
import { makeLeanArtifactFast } from "./src/artifact.js";
import { serialProof, serialProofFast } from "./src/sign.js";
import { foldCoordinatorInThread, parallelProof, parallelProofFast } from "./src/fold-coordinator.js";
import { merkle_partSizeFor } from "./src/merkle/fold.js";
import { merkle_leafHash, merkle_nodeHash } from "./src/merkle/tree.js";

const MNEMONIC = "test test test test test test test test test test test junk";
const XPUB = xpubForLane(MNEMONIC);
const WIDTHS = process.argv.slice(2).map(Number).filter((n) => n > 0);
if (WIDTHS.length === 0) WIDTHS.push(4096, 8192, 16384);

const lines = [];
const record = (line) => { console.log(line); lines.push(line); };

// A fake spawner for the ORIGINAL parallelProof (its worker pool): runs the
// part job in-thread.
let onmessage = null;
const partSpawn = async () => {
  let onmessage = null;
  return {
    postMessage: (job) => {
      const fam = HDNodeWallet.fromExtendedKey(job.xpub).deriveChild(0);
      const start = job.partIndex * job.partSize;
      let level = [];
      for (let i = start; i < start + job.partSize; i++) level.push(merkle_leafHash(fam.deriveChild(i).address));
      while (level.length > 1) {
        const next = new Array(level.length / 2);
        for (let i = 0; i < level.length; i += 2) next[i / 2] = merkle_nodeHash(level[i], level[i + 1]);
        level = next;
      }
      queueMicrotask(() => onmessage({ data: { id: job.id, ok: true, root: level[0] } }));
    },
    set onmessage(f) { onmessage = f; },
    set onerror(f) {},
    terminate: () => {},
  };
};

record(`# bench-vanilla-proof  ${new Date().toISOString()}`);
record(`# mnemonic=${MNEMONIC.split(" ")[0]}... xpub=${XPUB.slice(0, 14)}…`);

for (const W of WIDTHS) {
  const partSize = merkle_partSizeFor(W, 2048);
  const mine = foldCoordinatorInThread({ xpub: XPUB, width: W, partLeaves: partSize });
  const lean = makeLeanArtifactFast({ stemXpub: XPUB, width: W, root: mine.root, partSize, partRoots: mine.partRoots });
  const leafIndex = Math.min(1234, W - 1);
  const parts = W / partSize;

  // old: serialProof — the whole-tree slice.
  let t0 = performance.now();
  let p = serialProof(lean, leafIndex);
  let t1 = performance.now();
  record(`W=${W} parts=${parts} leaf=${leafIndex}  serialProof(old)  ${((t1 - t0) / 1000).toFixed(2)} s  siblings=${p.siblings.length}`);

  // new: serialProofFast — the thin slice.
  t0 = performance.now();
  const p2 = serialProofFast(lean, leafIndex);
  t1 = performance.now();
  record(`W=${W} parts=${parts} leaf=${leafIndex}  serialProofFast(new)  ${((t1 - t0) / 1000).toFixed(2)} s  siblings=${p2.siblings.length}`);

  if (JSON.stringify(p.siblings) !== JSON.stringify(p2.siblings))
    throw new Error(`W=${W}: serialProofFast siblings differ from serialProof`);

  // old: parallelProof — the whole-tree fan-out (fake in-thread spawner).
  t0 = performance.now();
  let pg = await parallelProof({ spawn: partSpawn, workerUrl: "x", xpub: XPUB, width: W, leafIndex, partLeaves: partSize, cap: 4 });
  t1 = performance.now();
  record(`W=${W} parts=${parts} leaf=${leafIndex}  parallelProof(old)  ${((t1 - t0) / 1000).toFixed(2)} s  siblings=${pg.siblings.length}`);

  // new: parallelProofFast — reads the part roots, folds one part, seals.
  t0 = performance.now();
  const pg2 = await parallelProofFast({ xpub: XPUB, width: W, leafIndex, partLeaves: partSize, partRoots: mine.partRoots, root: mine.root });
  t1 = performance.now();
  record(`W=${W} parts=${parts} leaf=${leafIndex}  parallelProofFast(new)  ${((t1 - t0) / 1000).toFixed(2)} s  siblings=${pg2.siblings.length}`);

  if (JSON.stringify(pg.siblings) !== JSON.stringify(pg2.siblings))
    throw new Error(`W=${W}: parallelProofFast siblings differ from parallelProof`);
}

appendFileSync(new URL("./bench-vanilla-proof.out", import.meta.url), lines.join("\n") + "\n");
