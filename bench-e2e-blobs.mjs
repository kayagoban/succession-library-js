// bench-e2e-blobs.mjs — produces the fixture blobs for the contract check.
//
// Run:  node bench-e2e-blobs.mjs > /home/cthomas/src/succession-contracts/test/fixtures/e2e-blobs.json
//
// It signs ONE message at ONE height with BOTH pipelines (the simple
// serialSignPersonal and the fast serialSignPersonalFast) on the same
// schedule, and dumps the blob each produces, plus the schedule root and the
// constants (mnemonic, width, deployHeight, validityWindow, message).
// The forge test test/E2E-valid.t.sol deploys SuccessionWallet with this
// root and calls isValidSerialSignature on each blob.

import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  xpubForLane, mineXpubFast, serialSignPersonal, serialSignPersonalFast,
} from "./src/index.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const XPUB = xpubForLane(MNEMONIC);
const WIDTH = 64;
const PART = 16;
const DEPLOY = 1000;
const VW = VALIDITY_WINDOW_BLOCKS;
const HEIGHT = DEPLOY + 2 * VW + 1;     // window 2 → leafIndex 2
const MESSAGE = ethers.keccak256(ethers.toUtf8Bytes("hello e2e"));
const MESSAGE_HEX = "68656c6c6f20653265"; // "hello e2e"

const seedRoot = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const leafKeyFor = (i) => seedRoot.derivePath(`${MESSAGE_LANE_ROOT}${i}`);
const DEVICE = {
  getAddress: async (path) => { throw new Error("not needed"); },
  signSerialDigest: async (path, digest) =>
    new ethers.SigningKey(seedRoot.derivePath(path).privateKey).sign(digest).serialized,
};

// The provider: answers serialRoot() and maxHeightAhead() like the wallet does.
const root = (await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART })).root;
const iface = new ethers.Interface([
  "function serialRoot() view returns (bytes32)",
  "function maxHeightAhead() view returns (uint64)",
]);
const provider = {
  getBlockNumber: async () => HEIGHT,
  call: async ({ data }) => {
    if (data.slice(0, 10) === iface.getFunction("serialRoot").selector) return root;
    if (data.slice(0, 10) === iface.getFunction("maxHeightAhead").selector)
      return ethers.AbiCoder.defaultAbiCoder().encode(["uint64"], [50400]);
    throw new Error("shim: unknown call");
  },
  send: async () => { throw new Error("no RPC"); },
};

const artifact = await mineXpubFast({ xpub: XPUB, width: WIDTH, partLeaves: PART });
artifact.deployHeight = DEPLOY;
const cfg = { WALLET: "0x" + "22".repeat(20), provider, MNEMONIC };
const pc = { messageHex: MESSAGE_HEX, height: HEIGHT };
const log = () => {};

const slow = await serialSignPersonal(pc, cfg, log, DEVICE, artifact, DEPLOY, VW);
const fast = await serialSignPersonalFast(pc, cfg, log, DEVICE, artifact, DEPLOY, VW);

const out = {
  mnemonic: MNEMONIC,
  width: WIDTH,
  deploy: DEPLOY,
  validityWindow: Number(VW),
  height: HEIGHT,
  message: MESSAGE,
  messageHex: MESSAGE_HEX,
  root,
  slow: {
    height: slow.blob.height, serialKey: slow.blob.serialKey,
    signature: slow.blob.signature, leafIndex: slow.blob.leafIndex,
    width: slow.blob.width, siblings: slow.blob.siblings, encoded: slow.encoded,
  },
  fast: {
    height: fast.blob.height, serialKey: fast.blob.serialKey,
    signature: fast.blob.signature, leafIndex: fast.blob.leafIndex,
    width: fast.blob.width, siblings: fast.blob.siblings, encoded: fast.encoded,
  },
  identical: slow.encoded === fast.encoded,
};
console.log(JSON.stringify(out, null, 2));
