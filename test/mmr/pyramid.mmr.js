// REFERENCE COPY — the MMR-era test as it stood before the vanilla migration
// (git 5647f42). Not run by `npm test` (it is outside test/*.test.js) and it
// imports names the vanilla library no longer exports. Kept beside the
// vanilla tests (test/merkle_*.test.js) so the two can be read together.
#!/usr/bin/env node
// test/pyramid.test.js — THE COORDINATOR'S NETS. Drives the REAL
// plugin/src/fold-coordinator.js against Node worker_threads (the spawn
// injection point), with pyramidFold as the single-thread oracle.
//
//   PC1  width 512 in one wave (cap 8, 4 parts): root == pyramidFold's
//   PC2  width 12,600 (the plan's precursor): root == oracle, waves cycle
//   PC3  cap enforcement observed (spawn counter never exceeds cap)
//   PC4  loud death: a poisoned chunk fails the whole fold — no silent root
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, AbiCoder } from "ethers";
import { foldCoordinator, nodeWorkerSpawner } from "../src/index.js";
import { foldRange } from "../src/index.js";
import {
  decompose, mergeState, getSize, peakBagging,
} from "../src/index.js";
import { xpubForLane, MESSAGE_LANE_ROOT } from "../src/index.js";
import { Mnemonic } from "ethers";

const dataHashOf = (i) => keccak256(AbiCoder.defaultAbiCoder().encode(["uint256"], [i]));

// THE DERIVATION FIXTURE (§5.1.1 era): the harness mnemonic's lane stem.
// foldRange derives real addresses from this — the nets now exercise the
// actual derivation path end-to-end, not synthetic hashes.
const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC, MESSAGE_LANE_ROOT);

// Node-side spawner: wrap worker_threads in the injected shape.
// The worker file imports mmr.js (ESM) via dynamic import — same code the
// browser bundle runs.
const dir = mkdtempSync(join(tmpdir(), "pyr-"));
const workerPath = join(dir, "chunk-worker.cjs");
// THE DERIVATION CONTRACT WORKER (§5.1.1): derives its own leaves from the
// xpub via fold-range.js — the exact code the plugin's chunk-worker bundle
// runs. leafData never crosses a message boundary.
const ENTRY_HREF = new URL("../src/index.js", import.meta.url).href;
writeFileSync(workerPath, `
const { parentPort } = require("node:worker_threads");
(async () => {
  const { foldRange } = await import(${JSON.stringify(ENTRY_HREF)});
  parentPort.on("message", async (msg) => {
    try {
      // foldRange is ASYNC (the yield law — sub-chunks breathe): await it
      // or summitHash is undefined and the failure surfaces 3 layers up.
      const r = await foldRange({ xpub: msg.xpub, startIdx: msg.startIdx, endIdx: msg.endIdx, subSize: msg.subSize });
      parentPort.postMessage({ id: msg.id, ok: true, summitHash: r.summitHash, width: String(r.width) });
    } catch (e) {
      parentPort.postMessage({ id: msg.id, ok: false, error: e.message });
    }
  });
})();
`);
// Node's worker_threads is an EventEmitter, not a MessagePort: the RAW
// Worker lacks onmessage. The adapter (tested first in mmr-scratch, then
// promoted) normalizes it to the browser shape the coordinator consumes.
const nodeSpawn = nodeWorkerSpawner(workerPath);

// single-thread oracle: foldRange (which IS the promoted foldRange now) —
// the coordinator must agree with the same module running solo.
// For synthetic-data nets (PC3/PC4) the leaf-space oracle stays via
// buildChunk chains; for derivation nets (PC1/PC2) it is foldRange itself.
function soloPyramid(leaves) {
  const parts = decompose(leaves.length);
  let w = 0, peaks = [], off = 0;
  for (const part of parts) {
    const c = buildChunk(leaves.slice(off, off + part), getSize(BigInt(off)));
    off += part;
    if (w === 0) { w = part; peaks = c.peaks; }
    else { const m = mergeState(w, peaks, c.peaks[0], part); w = Number(m.newWidth); peaks = m.newPeaks; }
  }
  return { root: peakBagging(BigInt(w), peaks), width: w, peaks };
}
import { buildChunk as _bc } from "../src/index.js";
const buildChunk = _bc;

test("PC1: coordinator folds width 512 == single-thread foldRange", async () => {
  const W = 512;
  const solo = await foldRange({ xpub: XPUB, startIdx: 0, endIdx: W });
  // the full-range solo answer is ONE mountain; the coordinator decomposes
  // and merges — the comparison root must come from the composite, so use
  // pyramidFold-equivalent: foldRange over the WHOLE range gives the same
  // mountain-summit path only for power-of-two W. For the triple, compare
  // against solo's root when W is a power of two (512 IS).
  const got = await foldCoordinator({ spawn: nodeSpawn, xpub: XPUB, width: W });
  assert.equal(got.root, solo.root, "coordinator root == solo root");
  assert.equal(got.width, W, "width");
});

test("PC2: width 12,600 through waves == composite foldRange oracle", async () => {
  const W = 12600;
  // oracle: fold each part solo, merge in order (the fr-net composite that
  // caught the base-shift discovery — now the standing oracle)
  const parts = decompose(W);
  let w = 0, peaks = [], off = 0;
  for (const part of parts) {
    const r = await foldRange({ xpub: XPUB, startIdx: off, endIdx: off + part }); // async: the yield law
    off += part;
    if (w === 0) { w = part; peaks = [r.summitHash]; } // a part IS one mountain
    else { const m = mergeState(w, peaks, r.summitHash, part); w = Number(m.newWidth); peaks = m.newPeaks; }
  }
  const oracleRoot = peakBagging(BigInt(w), peaks);
  const got = await foldCoordinator({ spawn: nodeSpawn, xpub: XPUB, width: W, cap: 4 });
  assert.equal(got.root, oracleRoot, "coordinator root == composite oracle root (waved)");
  assert.equal(got.width, W, "width");
});

test("PC3: the cap is honored — spawn count never exceeds it (width 4095 = twelve 1-bits)", async () => {
  // NB: 2048 would be ONE part (2^11 is a single bit in the binary
  // expansion — the first draft of this test confused exponent with count).
  // 4095 = 0b111111111111: TWELVE parts, three waves at cap 3.
  const W = 4095;
  let spawns = 0, maxLive = 0, live = 0;
  const countingSpawn = async () => {
    spawns++; live++; maxLive = Math.max(maxLive, live);
    const w = await nodeSpawn();
    const origTerm = w.terminate.bind(w);
    w.terminate = () => { live--; return origTerm(); };
    return w;
  };
  await foldCoordinator({ spawn: countingSpawn, xpub: XPUB, width: W, cap: 3 });
  assert.equal(spawns, 12, "one spawn per part (4095 has twelve 1-bits)");
  assert.ok(maxLive <= 3, `live workers peaked at ${maxLive}, cap was 3`);
});

test("PC4a: worker ERROR is loud — the coordinator rejects, naming the chunk", async () => {
  // NB: 512 = 2^9 = ONE part (id 0 only) — the first draft poisoned id 2
  // and thereby injected into a job that never existed. 1792 = 1024+512+256:
  // THREE parts, id 2 is real.
  const W = 1792;
  // inject an UNSPEAKABLE xpub on chunk 2: foldRange throws in the worker,
  // the worker's catch sends {ok:false}, the coordinator rejects.
  const poisoningSpawn = async () => {
    const w = await nodeSpawn();
    const origPost = w.postMessage.bind(w);
    w.postMessage = (msg) => {
      if (msg.id === 2) origPost({ ...msg, xpub: "not-an-xpub" });
      else origPost(msg);
    };
    return w;
  };
  await assert.rejects(
    () => foldCoordinator({ spawn: poisoningSpawn, xpub: XPUB, width: W }),
    /chunk 2 failed/,
    "a failed chunk must reject the whole fold, loudly"
  );
});

test("PC4b: DISHONEST DATA is NOT detectable by the coordinator — the control that names the boundary", async () => {
  // same width lesson: 1792, so id 2 exists.
  // In the derivation world the analog of poisoned leafData is a HIJACKED
  // range: redirect chunk 2 to derive a DIFFERENT xpub's leaves. Every
  // chunk folds "successfully", the coordinator merges happily — and the
  // root SILENTLY differs from the honest one. This is the discovered
  // boundary of the loud-death law: it covers worker FAILURES, not
  // dishonest derivation. Detection lives downstream (the contract's
  // verifyMinedArtifact spot-check / anchoring against the live
  // serialRoot), NOT in the coordinator. Pinned so nobody later believes
  // the coordinator guards what it cannot see.
  const W = 1792;
  const IMPOSTOR_XPUB = xpubForLane(Mnemonic.fromEntropy("0x" + "22".repeat(16)).phrase, MESSAGE_LANE_ROOT);
  const honest = await foldCoordinator({ spawn: nodeSpawn, xpub: XPUB, width: W });
  const poisoningSpawn = async () => {
    const w = await nodeSpawn();
    const origPost = w.postMessage.bind(w);
    w.postMessage = (msg) => {
      if (msg.id === 2) origPost({ ...msg, xpub: IMPOSTOR_XPUB });
      else origPost(msg);
    };
    return w;
  };
  const poisoned = await foldCoordinator({ spawn: poisoningSpawn, xpub: XPUB, width: W });
  assert.notEqual(poisoned.root, honest.root, "hijacked derivation yields a DIFFERENT root silently");
  // the honest control: a second clean run matches the first
  const clean = await foldCoordinator({ spawn: nodeSpawn, xpub: XPUB, width: W });
  assert.equal(clean.root, honest.root, "clean re-run matches (control case)");
});
