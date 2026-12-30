// chunk-worker.mjs — the worker file for the fast pipeline (Node worker_threads).
//
// The protocol the library speaks to a worker is one message in, one message
// out: { id, xpub, partIndex, partSize } -> { id, ok: true, root }.
// The same worker serves both the fast genesis (mineXpubFast: parts of
// partSize) and the pooled fast proof (parallelProofFast: sub-blocks of
// partSize / fineSplit, addressed by partIndex in the finer grid).
//
// In a browser, use the same body with `self.onmessage` / `self.postMessage`
// instead of parentPort (the browser Worker interface is the same shape).

import { parentPort } from "node:worker_threads";
import { foldRange } from "succession-library-js";

parentPort.on("message", async ({ id, xpub, partIndex, partSize, scheduleOrigin, validityWindow }) => {
  const startIdx = partIndex * partSize;
  try {
    const r = await foldRange({ xpub, startIdx, endIdx: startIdx + partSize, scheduleOrigin, validityWindow });
    parentPort.postMessage({ id, ok: true, root: r.root });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e.message });
  }
});
