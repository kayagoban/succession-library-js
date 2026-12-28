// succession-library-js — the lean artifact: the schedule memory stores the
// DERIVATION (stem xpub + root), not the derived list. Plus the parse /
// serialize helpers and the chain anchor.
//
// THE VANILLA TREE (the MMR is retired):
//   leaf hash   = keccak256( keccak256( abi.encode(["address"], [addr]) ) )
//   branch hash = keccak256( concat( sorted(a, b) ) )
//   root        = the single top hash of the fixed-order level-by-level fold
//
// A schedule's width is a POWER OF TWO (ruling, Dec 28 2026): the tree is a
// perfect tree over 2^n leaves, the fold is one fixed-order pass, and a
// non-power-of-two width is refused — the caller picks 2^n keys, not n keys.
//
// There is NO width 0 (ruling 3): a wallet cannot be deployed without a
// functioning serial root, so the first mine always carries a real leaf set.
//
// The blob's leaf index is 0-based (ruling 2): window ordinal w (1-based) is
// leafIndex w-1.
//
// ============================================================================
// VII. THE LEAN ARTIFACT (Dec 22, project ruling): the schedule memory stores
// the DERIVATION, not the derived list.
//
// Stored fields (≈1 KB at ANY width):
//   { version, kind:"lean", lane, stemXpub, width, root, deployHeight }
//
// Retired fields: addresses[], paths[], peaks[].
// Address w = stemXpub → deriveChild(0) → deriveChild(w) (~0.84 ms).
//
// Integrity does not weaken: anchorArtifact(provider, walletAddress, lean) —
// lean.root == live serialRoot() — ties the whole record to the chain at
// sign time.
// ============================================================================

import { ethers, HDNodeWallet } from "ethers";
import { MESSAGE_LANE_ROOT } from "./config.js";
import { leafHash as merkleLeafHash } from "./merkle/tree.js";

/// Width invariant, enforced at the artifact door (ruling 1):
/// a power of two, at least 1 (rule 3: no width 0).
function assertWidth(width) {
  if (!Number.isInteger(width) || width < 1)
    throw new Error(`makeLeanArtifact: width must be a positive integer (got ${width})`);
  if ((width & (width - 1)) !== 0)
    throw new Error(`makeLeanArtifact: width ${width} is not a power of two — pick 2^n keys`);
  return width;
}

/// Build a lean artifact from the mine's outputs. `stemXpub` is the LANE STEM
/// xpub (xpubForLane's output — the hardened stem; account 0 and leaves stay
/// non-hardened children, the §V lane-shape law). `root`/`width` come from
/// the fold; `deployHeight` is stamped at deployment.
export function makeLeanArtifact({ lane = MESSAGE_LANE_ROOT, stemXpub, width, root }) {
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
    deployHeight: null, // stamped at deployment (the receipt's block)
  };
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

/// The schedule's leaf-HASH accessor for the vanilla tree — a function
/// (ordinal 0-based) -> 32-byte leaf hash (the double keccak of the
/// derived address). The slice cache takes leafAt over 0-based ordinals.
/// Carries { width } so the lazy contract is self-describing.
export function leanLeafHashAt(lean) {
  const stem = HDNodeWallet.fromExtendedKey(lean.stemXpub);
  const fam = stem.deriveChild(0);
  const leafAt = (i) => {
    if (!Number.isInteger(i) || i < 0 || i >= lean.width)
      throw new Error(`leanLeafHashAt: index ${i} outside schedule (width ${lean.width})`);
    return merkleLeafHash(fam.deriveChild(i).address);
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
