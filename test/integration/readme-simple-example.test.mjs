// Runs the README's "simple pipeline" example against a real on-chain oracle:
//   mineFromXpub(provider, ORACLE_ADDRESS, xpub, { count }) -> artifact
//   makeLeanArtifact({ stemXpub, width, root })             -> lean
//   serialSignPersonal(...)                                 -> blob
import assert from "node:assert/strict";
import { JsonRpcProvider, Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  xpubForLane, mineFromXpub, makeLeanArtifact, serialSignPersonal,
  VALIDITY_WINDOW_BLOCKS, serialDigestJS,
} from "../../src/index.js";

const RPC = "http://127.0.0.1:8545";
const ORACLE_ADDRESS = "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0"; // the deployed registry
const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;

const provider = new JsonRpcProvider(RPC);
const xpub = xpubForLane(MNEMONIC);

// 1. Genesis: the contract's computeRoot folds the schedule. The leaf for
// window i is the block height windowStart(i) — the block clock names it.
const ORIGIN = 1; // a fresh localnet
const VW = VALIDITY_WINDOW_BLOCKS;
const artifact = await mineFromXpub(provider, ORACLE_ADDRESS, xpub,
  { count: 16, scheduleOrigin: ORIGIN, validityWindow: VW });
console.log("mineFromXpub:", artifact.width, artifact.root);

// 2. The lean record.
const lean = makeLeanArtifact({ stemXpub: xpub, width: artifact.width, root: artifact.root,
  scheduleOrigin: ORIGIN, validityWindow: VW });

// 3. Sign — needs the wallet's serialRoot()/maxHeightAhead() and a block number.
const seedRoot = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const DEVICE = {
  getAddress: async (path) => seedRoot.derivePath(path).address,
  signSerialDigest: async (path, digest) =>
    new ethers.SigningKey(seedRoot.derivePath(path).privateKey).sign(digest).serialized,
};
// (sign step is exercised in readme-examples.test.mjs with a shim provider;
//  here we only assert the mined root is the OZ tree root of the same leaves.)
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
const fam = HDNodeWallet.fromExtendedKey(xpub).deriveChild(0);
const addrs = Array.from({ length: 16 }, (_, i) => fam.deriveChild(ORIGIN + i * VW).address);
const oz = StandardMerkleTree.of(addrs.map((a) => [a]), ["address"], { sortLeaves: false });
assert.equal(artifact.root, oz.root, "mineFromXpub root == OZ root");
console.log("README simple-pipeline example: mineFromXpub root == OZ root ✓");
