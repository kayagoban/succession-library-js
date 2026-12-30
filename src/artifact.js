// succession-library-js — the lean artifact: the schedule memory stores the
// DERIVATION (stem xpub + root), not the derived list. Plus the parse /
// serialize helpers and the chain anchor.
//
// THE TREE:
//   leaf hash   = keccak256( keccak256( abi.encode(["address"], [addr]) ) )
//   branch hash = keccak256( concat( sorted(a, b) ) )
//   root        = the single top hash of the fixed-order level-by-level fold
//
// A schedule's width is a power of two; the fold is one fixed-order pass and
// any other width is refused. A wallet cannot exist without a serial root,
// so width 0 is refused too. The blob's leaf index is 0-based: window w <->
// leafIndex w.
//
// ============================================================================
// THE LEAN ARTIFACT: the schedule memory stores the DERIVATION, not the
// derived list.
//
// Stored fields (≈1 KB at ANY width):
//   { version, kind:"lean", lane, stemXpub, width, root, scheduleOrigin, validityWindow }
//
// Address w = stemXpub → deriveChild(windowStart(w)) (~0.84 ms): the leaf's
// path segment is the window's opening block height.
//
// Integrity does not weaken: anchorArtifact(provider, walletAddress, lean) —
// lean.root == live serialRoot() — ties the whole record to the chain at
// sign time.
// ============================================================================

import { ethers, HDNodeWallet } from "ethers";
import { MESSAGE_LANE_ROOT } from "./config.js";
import { windowStartJS } from "./lanes.js";
import { merkle_leafHash as merkleLeafHash } from "./merkle/tree.js";

/// Width invariant, enforced at the artifact door: a power of two, at least 1.
function assertWidth(width) {
  if (!Number.isInteger(width) || width < 1)
    throw new Error(`makeLeanArtifact: width must be a positive integer (got ${width})`);
  if ((width & (width - 1)) !== 0)
    throw new Error(`makeLeanArtifact: width ${width} is not a power of two — pick 2^n keys`);
  return width;
}

/// Build a lean artifact from the mine's outputs. `stemXpub` is the LANE STEM
/// xpub (xpubForLane's output — the hardened stem; the leaf stays a
/// non-hardened child). `root`/`width` come from the fold. `scheduleOrigin`
/// is the block the schedule begins — the block-clock anchor for the leaf
/// path (window i's leaf is deriveChild(windowStart(i))).
export function makeLeanArtifact({ lane = MESSAGE_LANE_ROOT, stemXpub, width, root, scheduleOrigin = null, validityWindow = null }) {
  if (!stemXpub || typeof stemXpub !== "string" || !/^(xpub|tpub)/.test(stemXpub))
    throw new Error("makeLeanArtifact: stemXpub required (xpub…/tpub… string)");
  assertWidth(width);
  if (!root || !/^0x[0-9a-fA-F]{64}$/.test(root))
    throw new Error("makeLeanArtifact: root required (bytes32 hex)");
  return {
    version: 1,
    kind: "lean",
    lane,
    stemXpub,
    width: Number(width),
    root: String(root),
    scheduleOrigin,
    validityWindow,
  };
}

/// THE LEAN ARTIFACT WITH PART ROOTS: the same record plus the mine's
/// per-part roots (the answers it already had in hand — zero extra hashing),
/// which is what makes serialProofFast / parallelProofFast read the upper
/// path instead of re-folding the tree. `partSize` is the part granularity;
/// partRoots.length must equal width / partSize.
///
/// makeLeanArtifact (the plain record) is left untouched beside this.
export function makeLeanArtifactFast({ lane = MESSAGE_LANE_ROOT, stemXpub, width, root, partSize, partRoots, scheduleOrigin = null, validityWindow = null }) {
  if (!stemXpub || typeof stemXpub !== "string" || !/^(xpub|tpub)/.test(stemXpub))
    throw new Error("makeLeanArtifactFast: stemXpub required (xpub…/tpub… string)");
  assertWidth(width);
  if (!root || !/^0x[0-9a-fA-F]{64}$/.test(root))
    throw new Error("makeLeanArtifactFast: root required (bytes32 hex)");
  if (!Number.isInteger(partSize) || partSize < 1 || (partSize & (partSize - 1)) !== 0)
    throw new Error(`makeLeanArtifactFast: partSize ${partSize} must be a power of two`);
  if (width % partSize !== 0)
    throw new Error(`makeLeanArtifactFast: width ${width} is not a multiple of partSize ${partSize}`);
  if (!Array.isArray(partRoots) || partRoots.length !== width / partSize)
    throw new Error(`makeLeanArtifactFast: partRoots length ${partRoots?.length} does not match ${width / partSize} parts`);
  for (const h of partRoots) {
    if (typeof h !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(h))
      throw new Error("makeLeanArtifactFast: partRoots[] must be bytes32 hex strings");
  }
  return {
    version: 1,
    kind: "lean",
    lane,
    stemXpub,
    width: Number(width),
    root: String(root),
    deployHeight: null, // stamped at deployment
    partSize: Number(partSize),
    partRoots: partRoots.map(String),
    scheduleOrigin,
    validityWindow,
  };
}

/// The leaf at window i (0-based window index) — derived, never read from
/// a list. THE one derivation the sign path needs. Costs ~0.84 ms. The leaf
/// is the window's block height: deriveChild(windowStart(i)).
export function leanLeafAddress(lean, i) {
  if (!lean?.stemXpub) throw new Error("leanLeafAddress: artifact carries no stemXpub");
  if (!Number.isInteger(i) || i < 0 || i >= lean.width)
    throw new Error(`leanLeafAddress: window ${i} outside schedule (width ${lean.width})`);
  if (lean.scheduleOrigin == null || lean.validityWindow == null)
    throw new Error("leanLeafAddress: artifact carries no scheduleOrigin/validityWindow (the block clock names the leaf)");
  const stem = HDNodeWallet.fromExtendedKey(lean.stemXpub);
  const h = windowStartJS(lean.scheduleOrigin, lean.validityWindow, i);
  return stem.deriveChild(0).deriveChild(h).address;
}

/// The schedule's leaf-HASH accessor for the vanilla tree — a function
/// (ordinal 0-based) -> 32-byte leaf hash (the double keccak of the
/// derived address). The slice cache takes leafAt over 0-based ordinals.
/// Carries { width } so the lazy contract is self-describing.
export function leanLeafHashAt(lean) {
  if (lean.scheduleOrigin == null || lean.validityWindow == null)
    throw new Error("leanLeafHashAt: artifact carries no scheduleOrigin/validityWindow (the block clock names the leaf)");
  const stem = HDNodeWallet.fromExtendedKey(lean.stemXpub);
  const leafAt = (i) => {
    if (!Number.isInteger(i) || i < 0 || i >= lean.width)
      throw new Error(`leanLeafHashAt: index ${i} outside schedule (width ${lean.width})`);
    return merkleLeafHash(stem.deriveChild(0).deriveChild(windowStartJS(lean.scheduleOrigin, lean.validityWindow, i)).address);
  };
  leafAt.width = lean.width;
  return leafAt;
}

/// Integrity anchor: the lean record's root must equal the LIVE serialRoot
/// on-chain. One eth_call. Call BEFORE any proof work at sign time.
export async function anchorArtifact(provider, walletAddress, lean) {
  if (lean?.kind !== "lean") throw new Error("anchorArtifact: not a lean artifact (kind " + lean?.kind + ")");
  const iface = new ethers.Interface(["function serialRoot() view returns (bytes32)"]);
  const raw = await provider.call({ to: walletAddress, data: iface.encodeFunctionData("serialRoot", []) });
  const live = ethers.hexlify(ethers.zeroPadValue(raw, 32));
  if (String(lean.root).toLowerCase() !== live.toLowerCase()) {
    throw new Error(
      `lean artifact not anchored: root ${lean.root} != live serialRoot ${live} — rebuild the artifact from the chain before signing`);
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
