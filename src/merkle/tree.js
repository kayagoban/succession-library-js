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
//
// THE LEAF HASH IS A PARAMETER. The schedule's leaf is the bare address hash;
// a wallet's leaf also binds the position, and both are the same fold over
// the same node hash. The schedule leaf is the default everywhere, so the
// callers that predate the wallet keep working unchanged.

import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { keccak256, AbiCoder, concat } from "ethers";

const abi = AbiCoder.defaultAbiCoder();

/// The leaf hash: keccak256(keccak256(abi.encode(["address"], [addr]))).
/// Takes the address (string) and returns the 32-byte hex leaf hash.
/// Same recipe as OZ standardLeafHash(["address"], [addr]).
export function merkle_leafHash(address) {
  return keccak256(keccak256(abi.encode(["address"], [address])));
}

/// The wallet leaf: keccak256(concat(keccak256(abi.encode(address)), uint32be(index))).
/// Note it is the SINGLE keccak of the ABI-encoded address — the schedule leaf
/// is a double keccak; this one matches SerialWallet.lock's leaf("addr", u32).
/// The index is 4 bytes (Solidity abi.encodePacked of a uint32). Index-bound on
/// purpose: the node hash sorts its pair, so without the index a proof would
/// only say "somewhere in the tree".
export function merkle_walletLeafHash(address, index) {
  const inner = keccak256(abi.encode(["address"], [address]));
  const idx = "0x" + Number(index).toString(16).padStart(8, "0");
  return keccak256(concat([inner, idx]));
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

/// The schedule leaf: the address alone (the index is ignored).
const scheduleLeaf = (address, _index) => merkle_leafHash(address);

/// Build the OZ tree for a schedule from its leaf VALUES (addresses), in
/// SCHEDULE ORDER. Isolated here so no caller repeats the option.
/// leafHash(address, index) -> 32-byte leaf hash; the schedule leaf by default.
function treeOf(addresses, leafHash = scheduleLeaf) {
  if (!Array.isArray(addresses) || addresses.length === 0)
    throw new Error("merkle: the schedule has no leaves");
  const n = addresses.length;
  if ((n & (n - 1)) !== 0)
    throw new Error(`merkle: leaf count ${n} is not a power of two`);
  if (leafHash === scheduleLeaf)
    return StandardMerkleTree.of(
      addresses.map((a) => [a]),
      ["address"],
      TREE_OPTIONS,
    );
  // A custom leaf: OZ's standard encoder hashes the value itself, so the
  // tree is folded here with the same node hash. The leaf list is the
  // fixed-order fold, same as the schedule tree.
  return customTree(addresses, leafHash);
}

/// The OZ-dialect tree over custom leaf hashes: fixed-order fold, sorted-pair
/// node hash, and getProof/proof index arithmetic identical to OZ.
function customTree(addresses, leafHash) {
  const leafHashes = addresses.map((a, i) => leafHash(a, i));
  const levels = [leafHashes];
  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const next = new Array(prev.length / 2);
    for (let i = 0; i < prev.length; i += 2) next[i / 2] = merkle_nodeHash(prev[i], prev[i + 1]);
    levels.push(next);
  }
  const root = levels[levels.length - 1][0];
  return {
    root,
    getProof(index) {
      if (!Number.isInteger(index) || index < 0 || index >= addresses.length)
        throw new Error(`merkle: leafIndex ${index} outside width ${addresses.length}`);
      const proof = [];
      let idx = index;
      for (let h = 0; h < levels.length - 1; h++) {
        proof.push(levels[h][idx ^ 1]);
        idx >>= 1;
      }
      return proof;
    },
  };
}

/// The root of a full schedule: leafAt(leafIndex) -> address, 0-based.
/// leafHash(address, index) pins the leaf formula (the schedule leaf default).
export function merkle_computeRoot(leafAt, width, leafHash = scheduleLeaf) {
  const addresses = new Array(width);
  for (let i = 0; i < width; i++) addresses[i] = leafAt(i);
  return treeOf(addresses, leafHash).root;
}

/// The OZ sibling proof for a leaf at leafIndex (0-based), against the given
/// leaf values (a function or an array of addresses in schedule order).
/// Returns the flat bottom-up sibling array MerkleProof.merkle_verify takes.
export function merkle_proofAt(leafAt, width, leafIndex, leafHash = scheduleLeaf) {
  const addresses = new Array(width);
  for (let i = 0; i < width; i++) addresses[i] = leafAt(i);
  const tree = treeOf(addresses, leafHash);
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= width)
    throw new Error(`merkle: leafIndex ${leafIndex} outside width ${width}`);
  return tree.getProof(leafIndex);
}

/// Verify a proof against a root for the leaf value (an address).
/// The leaf VALUE (address string) goes in; the OZ tuple shape stays here.
/// leafHash(address, index) pins the leaf formula; index is needed only by a
/// position-bound leaf (the wallet's), and is ignored by the schedule leaf.
export function merkle_verify(proof, root, address, leafHash = scheduleLeaf, index = undefined) {
  if (leafHash === scheduleLeaf)
    return StandardMerkleTree.verify(root, ["address"], [address], proof);
  // custom leaf: climb from the leaf hash with the same sorted-pair node hash
  let node = leafHash(address, index);
  for (const s of proof) node = merkle_nodeHash(node, s);
  return node.toLowerCase() === String(root).toLowerCase();
}
