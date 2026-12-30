// simple-pipeline.mjs — the simple pipeline, end to end, against a local chain.
//
//   genesis:  mineFromXpub  (the contract's computeRoot oracle via eth_call)
//   artifact: makeLeanArtifact
//   sign:     serialSignPersonal  (the default proof: whole-tree fold)
//
// Run it against a running chain that has a SerialRootBuilder deployed:
//
//   RPC_URL=http://127.0.0.1:8545 \
//   ORACLE=0x...  MNEMONIC="..."  \
//   node examples/simple-pipeline.mjs
//
// (For a self-contained walkthrough with no RPC, see test/readme-simple-example.test.mjs.)

import { ethers } from "ethers";
import {
  xpubForLane, mineFromXpub, makeLeanArtifact,
  serialSignPersonal, VALIDITY_WINDOW_BLOCKS,
} from "succession-library-js";

const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const ORACLE = process.env.ORACLE;            // the SerialRootBuilder / SuccessionRegistry
const WALLET = process.env.WALLET;            // a deployed SuccessionWallet (for the sign step)
const MNEMONIC = process.env.MNEMONIC;        // a test mnemonic — never a real wallet's
const WIDTH = 1024;                           // a power of two
const DEPLOY_HEIGHT = 1000;                   // the wallet's deployHeight

if (!ORACLE || !MNEMONIC) {
  console.error("set ORACLE and MNEMONIC (see the header of this file)");
  process.exit(1);
}

const provider = new ethers.JsonRpcProvider(RPC_URL);
const xpub = xpubForLane(MNEMONIC);

// 1. Genesis: the contract's computeRoot folds the schedule (one eth_call per
//    chunk of leaves — no Merkle code runs here; the contract is the reference).
console.log("mining", WIDTH, "leaves through the oracle…");
const mine = await mineFromXpub(provider, ORACLE, xpub, {
  count: WIDTH,
  onProgress: (p) => console.log(`  ${p.phase}: ${p.done}/${p.total}`),
});
console.log("root:", mine.root);

// 2. The lean record (~1 KB).
const lean = makeLeanArtifact({ stemXpub: xpub, width: mine.width, root: mine.root });
lean.deployHeight = DEPLOY_HEIGHT;

// 3. Sign — the default proof builds the whole slice. The sign step needs a
//    deployed wallet address (the provider calls serialRoot() / maxHeightAhead()
//    on it); without WALLET we stop after the artifact.
if (!WALLET) {
  console.log("no WALLET set — stopping after the artifact (set WALLET for the sign step)");
  process.exit(0);
}
const height = await provider.getBlockNumber();
const cfg = { WALLET, provider };
// DEVICE is the caller's signing adapter: { signSerialDigest(path, digest) }
// and (for some calls) getAddress(path). Here a mnemonic-backed stand-in:
const seed = ethers.HDNodeWallet.fromSeed(ethers.Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const DEVICE = {
  getAddress: async (path) => seed.derivePath(path).address,
  signSerialDigest: async (path, digest) =>
    new ethers.SigningKey(seed.derivePath(path).privateKey).sign(digest).serialized,
};

const { blob, encoded } = await serialSignPersonal(
  { messageHex: Buffer.from("the simple pipeline").toString("hex"), height },
  cfg, console.log, DEVICE, lean, DEPLOY_HEIGHT, VALIDITY_WINDOW_BLOCKS);

console.log("blob:", {
  height: blob.height, serialKey: blob.serialKey, leafIndex: blob.leafIndex,
  width: blob.width, siblings: blob.siblings.length,
});
console.log("encoded bytes:", (encoded.length - 2) / 2);
