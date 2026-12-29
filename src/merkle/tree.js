// merkle/tree.js — the vanilla Merkle tree, THE OZ DIALECT.
//
// The tree layer is @openzeppelin/merkle-tree (the audited package). This
// module is the thin guarded wrapper: it fixes the one option that matters
// and re-exports the recipe so the rest of the library cannot call OZ the
// wrong way.
//
//   leaf hash   = keccak256( keccak256( abi.encode(["address"], [addr]) ) )
//                 (OZ standardLeafHash — a DOUBLE keccak)
//   branch hash = keccak256( concat( sorted(a, b) ) )    (OZ standardNodeHash:
//                 the two children ordered by BigInt value before hashing)
//   root        = the single top hash of the fixed-order level-by-level fold
//   leafIndex   = 0-based ordinal; the tree is a perfect tree over 2^n leaves.
//
// THE ORDER LAW: leaves are folded in SCHEDULE ORDER — no sorting of leaves.
// OZ's JS defaultOptions.sortLeaves is TRUE and silently reorders the leaves,
// breaking the window-index binding (leafIndex == windowOf(height)). This
// wrapper NEVER passes sortLeaves: true: the option does not appear on any
// call path in this module. The contract's fold is the fixed-order fold.
//
// TWO VALUES, DO NOT CONFUSE:
//   the LEAF VALUE  — the address (20 bytes, hex string) — what treeOf takes;
//   the LEAF HASH   — merkle_leafHash(address) = the double-keccak 32-byte hash.
// OZ's StandardMerkleTree.of(values, ["address"]) takes the VALUE and hashes
// it itself. Our callbacks (leafAt) return the VALUE (address) for the tree
// builders, and merkle_leafHash(value) for the slice cache (which hashes nodes).

import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { keccak256, AbiCoder, concat } from "ethers";

const abi = AbiCoder.defaultAbiCoder();

/// The leaf hash: keccak256(keccak256(abi.encode(["address"], [addr]))).
/// Takes the address (string) and returns the 32-byte hex leaf hash.
/// Same recipe as OZ standardLeafHash(["address"], [addr]).
export function merkle_leafHash(address) {
  return keccak256(keccak256(abi.encode(["address"], [address])));
}

/// The branch hash: keccak256(concat(sorted(a, b))) by BigInt value.
/// Same recipe as OZ standardNodeHash.
export function merkle_nodeHash(a, b) {
  const [x, y] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return keccak256(concat([x, y]));
}

/// The options every OZ tree in this library is built with. sortLeaves is
/// pinned false by construction — there is no way to build an unordered tree
/// here, even by accident.
const TREE_OPTIONS = Object.freeze({ sortLeaves: false });

/// Build the OZ tree for a schedule from its leaf VALUES (addresses), in
/// SCHEDULE ORDER. Isolated here so no caller repeats the option.
function treeOf(addresses) {
  if (!Array.isArray(addresses) || addresses.length === 0)
    throw new Error("merkle: the schedule has no leaves");
  const n = addresses.length;
  if ((n & (n - 1)) !== 0)
    throw new Error(`merkle: leaf count ${n} is not a power of two`);
  return StandardMerkleTree.of(
    addresses.map((a) => [a]),
    ["address"],
    TREE_OPTIONS,
  );
}

/// The root of a full schedule: leafAt(leafIndex) -> address, 0-based.
export function merkle_computeRoot(leafAt, width) {
  const addresses = new Array(width);
  for (let i = 0; i < width; i++) addresses[i] = leafAt(i);
  return treeOf(addresses).root;
}

/// The OZ sibling proof for a leaf at leafIndex (0-based), against the given
/// leaf values (a function or an array of addresses in schedule order).
/// Returns the flat bottom-up sibling array MerkleProof.merkle_verify takes.
export function merkle_proofAt(leafAt, width, leafIndex) {
  const addresses = new Array(width);
  for (let i = 0; i < width; i++) addresses[i] = leafAt(i);
  const tree = treeOf(addresses);
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= width)
    throw new Error(`merkle: leafIndex ${leafIndex} outside width ${width}`);
  return tree.getProof(leafIndex);
}

/// Verify a proof against a root for the leaf value (an address).
/// The leaf VALUE (address string) goes in; the OZ tuple shape stays here.
export function merkle_verify(proof, root, address) {
  return StandardMerkleTree.verify(root, ["address"], [address], proof);
}
