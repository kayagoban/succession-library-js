import { parentPort } from "node:worker_threads";
import { foldRange } from "../src/index.js";

parentPort.on("message", async ({ id, xpub, partIndex, partSize, scheduleOrigin, validityWindow }) => {
  const startIdx = partIndex * partSize;
  try {
    const r = await foldRange({ xpub, startIdx, endIdx: startIdx + partSize, scheduleOrigin, validityWindow });
    parentPort.postMessage({ id, ok: true, root: r.root });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e.message });
  }
});
