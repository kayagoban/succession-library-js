// succession-library-js — THE PUBLIC SURFACE (the barrel).
//
// The one import path a consumer uses:  import { … } from "succession-library-js"
// Every name the survey ruled IN is exported here; everything else in src/
// is an implementation detail.
//
// Sections: config (constants) · lanes (derivation) · mine (the computeRoot
// oracle, the one-call xpub mine, the graft) · artifact (the lean record) ·
// sign (serial message signing) · proof (MMR re-exports + the parallel
// proof) · helpers (underfundCheck, estimateGasLimit).

export {
  DEFAULT_CHUNK, MESSAGE_LANE_ROOT, RELEASE_CONFIG,
  VALIDITY_WINDOW_BLOCKS, MAX_HEIGHT_AHEAD_BLOCKS,
  STIPEND_WEI,
} from "./config.js";

export {
  deriveScheduleAddresses, deriveScheduleAddressesFromMnemonic,
  deriveScheduleAddressesStream, deriveScheduleAddressesChunked,
  xpubForLane,
  verifyParentNode, encodeXpub, makeFastNode,
} from "./lanes.js";

export {
  mineSchedule, mineFromXpub, buildScheduleArtifact, graftArtifact,
} from "./mine.js";

export {
  makeLeanArtifact, leanLeafAddress, leanLeafDataAt, anchorArtifact,
  parseArtifact, serializeArtifact,
} from "./artifact.js";

export {
  serialSignPersonal, serialSignTypedData, serialDigestJS, windowOfJS,
  serialProof, makeProofBuilder, ceilingCheck, CEILING_REFUSAL,
} from "./sign.js";

export {
  heightAt, getChildren, isLeaf, getSize, getLeafIndex, numOfPeaks,
  getPeakIndexes, hashLeaf, hashBranch, peakBagging, partialMountain,
  climbUpFromLeaf, mountainHeight,
  buildChunk, mergeState, decompose, pyramidFold,
} from "mmr-js";

export {
  parallelProof, stitchSiblings, verifyStitched, clampFineSplit,
  foldCoordinator, nodeWorkerSpawner,
} from "./fold-coordinator.js";

export { foldRange } from "./fold-range.js";

export { underfundCheck, estimateGasLimit } from "./helpers.js";

export {
  leafHash as merkleLeafHash, nodeHash as merkleNodeHash,
  computeRoot as merkleRoot, proofAt as merkleProofAt, verify as merkleVerify,
} from "./merkle/tree.js";

export {
  buildPart, buildSlice, pathInSlice, verifySlicePath, rollSlice, covers,
} from "./merkle/slice.js";
