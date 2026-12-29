// bench-part-worker.mjs — the Node worker for the {id, xpub, partIndex, partSize}
// part protocol (the same messages the plugin's chunk-worker.js speaks).
import { parentPort } from "node:worker_threads";
import { foldRange } from "./src/fold-range.js";

parentPort.on("message", async (job) => {
  try {
    const { id, xpub, partIndex, partSize } = job;
    const startIdx = partIndex * partSize;
    const r = await foldRange({ xpub, startIdx, endIdx: startIdx + partSize });
    parentPort.postMessage({ id, ok: true, root: r.root });
  } catch (e) {
    parentPort.postMessage({ id: job.id, ok: false, error: e?.message || String(e) });
  }
});
