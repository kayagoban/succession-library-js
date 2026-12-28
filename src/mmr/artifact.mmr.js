// REFERENCE COPY — the MMR-shaped implementation as it stood before the
// vanilla migration (git 5647f42). Not imported by the library and not
// reachable from the barrel. Kept beside the vanilla code so the two can be
// read together while the vanilla sign path is being finished.
//
// The imports below point at the pre-migration module paths; they will not
// resolve as-is (mmr-js is not a dependency of this branch).
//
// succession-library-js — the lean artifact: the schedule memory stores the
// DERIVATION (stem xpub + peaks), not the derived list. Plus the parse /
// serialize helpers and the chain anchor.
// Extracted from PQSidecar plugin/src/succession_library.js (Dec 26 2026).

import { ethers, HDNodeWallet } from "ethers";
import { MESSAGE_LANE_ROOT } from "./config.js";
import { numOfPeaks, peakBagging } from "mmr-js";

// ============================================================================
// VII. THE LEAN ARTIFACT (Dec 22, project ruling): the schedule memory stores
// the DERIVATION, not the derived list.
//
// Stored fields (≈1 KB at ANY width):
//   { version, kind:"lean", lane, stemXpub, width, peaks[], root, deployHeight }
//
// Retired fields: addresses[], paths[]. Address w = stemXpub →
// deriveChild(0) → deriveChild(w) (~0.84 ms, verified bit-identical to
// mnemonic derivation over 2,000 leaves). Bought by measurement: the
// materialized list at year width is ~138 MB — 13.8× chrome.storage.local's
// 10 MB quota — the fat shape CANNOT persist at production width.
//
// Integrity does not weaken: the summit check stays, and
// anchorArtifact(provider, walletAddress, lean) — peakBagging(width,peaks)
// == live serialRoot() — ties the whole record to the chain at sign time.
// ============================================================================

/// Build a lean artifact from the mine's outputs. `stemXpub` is the LANE STEM
/// xpub (xpubForLane's output — the hardened stem; account 0 and leaves stay
/// non-hardened children, the §V lane-shape law). `root`/`peaks`/`width` come
/// from the fold; `deployHeight` is stamped at deployment.
export function makeLeanArtifact({ lane = MESSAGE_LANE_ROOT, stemXpub, width, peaks, root, subSummits = null }) {
  if (!stemXpub || typeof stemXpub !== "string" || !/^(xpub|tpub)/.test(stemXpub))
    throw new Error("makeLeanArtifact: stemXpub required (xpub…/tpub… string)");
  if (!Number.isFinite(width) || width <= 0) throw new Error("makeLeanArtifact: positive width required");
  if (!Array.isArray(peaks) || peaks.length !== Number(numOfPeaks(width)))
    throw new Error(`makeLeanArtifact: peaks array (${peaks?.length}) does not match width ${width} (expected ${numOfPeaks(width)})`);
  if (!root) throw new Error("makeLeanArtifact: root required");
  // THE SUB-SUMMITS (Dec 24): optional; when present they are the mine's
  // per-part summits — {off, part, hash} — and the sign path can read the
  // sibling sub-summits instead of re-folding them. Validated below.
  if (subSummits != null) {
    if (!Array.isArray(subSummits) || subSummits.length === 0)
      throw new Error("makeLeanArtifact: subSummits must be a non-empty array");
    for (const s of subSummits) {
      if (typeof s?.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(s.hash))
        throw new Error("makeLeanArtifact: subSummits[].hash must be a bytes32 hex string");
      if (!Number.isInteger(s.off) || s.off < 0 || !Number.isInteger(s.part) || s.part < 1)
        throw new Error("makeLeanArtifact: subSummits[].{off,part} must be non-negative integers");
    }
  }
  const a = {
    version: 1,
    kind: "lean",
    lane,
    stemXpub,
    width: Number(width),
    peaks: peaks.map(String),
    root: String(root),
    deployHeight: null, // stamped at deployment (the receipt's block)
  };
  if (subSummits) a.subSummits = subSummits.map((s) => ({ off: s.off, part: s.part, hash: String(s.hash) }));
  return a;
}

/// The leaf at ordinal i (0-based window index) — derived, never read from
/// a list. THE one derivation the sign path needs. Costs ~0.84 ms.
export function leanLeafAddress(lean, i) {
  if (!lean?.stemXpub) throw new Error("leanLeafAddress: artifact carries no stemXpub");
  if (!Number.isInteger(i) || i < 0 || i >= lean.width)
    throw new Error(`leanLeafAddress: window ${i} outside schedule (width ${lean.width})`);
  const stem = HDNodeWallet.fromExtendedKey(lean.stemXpub);
  return stem.deriveChild(0).deriveChild(i).address;
}

/// The schedule's leaf-data accessor — the LAZY getter partialMountain now
/// accepts. Each call is one CKDpub step + the address recipe. Carries
/// { width } so the lazy contract is self-describing.
export function leanLeafDataAt(lean) {
  const stem = HDNodeWallet.fromExtendedKey(lean.stemXpub);
  const fam = stem.deriveChild(0);
  const leafAt = (i) => {
    if (!Number.isInteger(i) || i < 0 || i >= lean.width)
      throw new Error(`leanLeafDataAt: index ${i} outside schedule (width ${lean.width})`);
    return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address"], [fam.deriveChild(i).address]));
  };
  leafAt.width = lean.width;
  return leafAt;
}

/// Integrity anchor: the lean record's (width, peaks) must bag to the
/// LIVE serialRoot on-chain. One eth_call + a handful of local hashes.
/// Call BEFORE any proof work at sign time (cheap; fail fast).
export async function anchorArtifact(provider, walletAddress, lean) {
  if (lean?.kind !== "lean") throw new Error("anchorArtifact: not a lean artifact (kind " + lean?.kind + ")");
  const iface = new ethers.Interface(["function serialRoot() view returns (bytes32)"]);
  const raw = await provider.call({ to: walletAddress, data: iface.encodeFunctionData("serialRoot", []) });
  const live = ethers.hexlify(ethers.zeroPadValue(raw, 32));
  const bagged = peakBagging(lean.width, lean.peaks);
  if (bagged !== live) {
    throw new Error(
      `lean artifact not anchored: peakBagging(${lean.width}, peaks) = ${bagged} != live serialRoot ${live} — rebuild the artifact from the chain before signing`);
  }
  return { live, width: lean.width };
}

/// Parse: accepts the lean shape; the fat shape is READABLE one last era
/// (migration aid) but loudly marked.
export function parseArtifact(text) {
  const a = JSON.parse(text);
  if (a.version !== 1) throw new Error(`artifact version ${a.version} unsupported`);
  if (!a.root || typeof a.width !== "number") throw new Error("artifact missing root/width");
  if (a.kind === "lean" && !a.stemXpub) throw new Error("lean artifact missing stemXpub");
  return a;
}

/// Serialize: unchanged mechanics (JSON), lean or fat by input shape.
export function serializeArtifact(artifact) {
  return JSON.stringify(artifact, null, 2);
}
