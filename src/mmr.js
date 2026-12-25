// succession-library-js — the MMR dialect, re-exported from the mmr-js package.
// The dialect lives in its own generic repository (mmr-js, bit-for-bit pinned
// against the Solidity by the forge vectors). This module re-exports it so the
// library's public surface carries the whole dialect: the schedule tree, the
// proof helpers, and the parallel-proof fold primitives.
export {
  heightAt, getChildren, isLeaf, getSize, getLeafIndex, numOfPeaks,
  getPeakIndexes, hashLeaf, hashBranch, peakBagging, partialMountain,
  climbUpFromLeaf, mountainHeight,
  buildChunk, mergeState, decompose, pyramidFold,
} from "mmr-js";
