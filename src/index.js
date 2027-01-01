// succession-library-js — THE PUBLIC SURFACE (the barrel).
//
// The one import path a consumer uses:  import { … } from "succession-library-js"
// Every name the survey ruled IN is exported here; everything else in src/
// is an implementation detail.
//
// Sections: config (constants) · lanes (derivation) · mine (the computeRoot
// oracle, the one-call xpub mine, the graft) · artifact (the lean record) ·
// sign (serial message signing) · proof (the vanilla tree + the slice) ·
// helpers (underfundCheck, estimateGasLimit).
//
// THE TREE: leafHash is the double-keccak of the ABI-encoded address;
// nodeHash is the sorted pair; the root is the single top hash of the
// fixed-order level fold; a schedule's width is a power of two; the
// blob's leaf index is 0-based.

export {
  DEFAULT_CHUNK, MESSAGE_LANE_ROOT, RELEASE_CONFIG,
  VALIDITY_WINDOW_BLOCKS, MAX_HEIGHT_AHEAD_BLOCKS,
  STIPEND_WEI,
} from "./config.js";

export {
  deriveScheduleAddresses, deriveScheduleAddressesFromMnemonic,
  deriveScheduleAddressesStream, deriveScheduleAddressesChunked,
  xpubForLane, windowStartJS,
  verifyParentNode, encodeXpub, makeFastNode,
} from "./lanes.js";

export {
  mineSchedule, mineFromXpub, buildScheduleArtifact, mineXpubFast,
} from "./mine.js";

export {
  makeLeanArtifact, makeLeanArtifactFast, leanLeafAddress, leanLeafHashAt, anchorArtifact,
  parseArtifact, serializeArtifact,
} from "./artifact.js";

export {
  serialSignPersonal, serialSignTypedData, serialSignPersonalFast, serialSignTypedDataFast,
  serialSignPersonalCached, serialSignTypedDataCached, makeCachedProof,
  proofBuilderFast, serialDigestJS, windowOfJS,
  serialProof, serialProofFast, makeProofBuilder, makeProofBuilderFast, ceilingCheck, CEILING_REFUSAL,
} from "./sign.js";

export {
  parallelProof, parallelProofFast, clampFineSplit,
  foldCoordinator, foldCoordinatorSMP, foldCoordinatorInThread, foldPartInThread, nodeWorkerSpawner,
} from "./fold-coordinator.js";

export { foldRange } from "./fold-range.js";

export { merkle_buildThinSlice, merkle_fineSlice } from "./merkle/slice.js";

export {
  buildSliceForWindows, rollSliceForWindows, sliceCoversWindow,
  serializeSlice, deserializeSlice,
} from "./merkle/cache.js";

export { underfundCheck, estimateGasLimit } from "./helpers.js";

export {
  merkle_leafHash as merkleLeafHash, merkle_walletLeafHash as merkleWalletLeafHash,
  merkle_nodeHash as merkleNodeHash,
  merkle_computeRoot as merkleRoot, merkle_proofAt as merkleProofAt, merkle_verify as merkleVerify,
} from "./merkle/tree.js";

export {
  walletLaneRoot, walletStemXpub, walletFoldPart, walletFoldSMP, walletFirstKey, walletProofAt,
  walletEntryAddress,
} from "./merkle/wallettree.js";

export {
  merkle_buildPart, merkle_buildSlice, merkle_pathInSlice, merkle_verifySlicePath, merkle_rollSlice, merkle_covers,
} from "./merkle/slice.js";

export { merkle_foldHashes, merkle_foldPartRoots, merkle_partSizeFor, merkle_partRanges } from "./merkle/fold.js";
