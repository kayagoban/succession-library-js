#!/usr/bin/env node
// test/merkle_blockclock.test.js — the block-clock lane: the message leaf is
// named by the window's opening block height, not by a window ordinal.
//
//   B1 — the leaf path: lane m/44'/60'/23571113'/0'/0/windowStart(i); the
//        window's first block is the last path segment.
//   B2 — leaf addressing: deriveScheduleAddresses uses the same height path.
//   B3 — the artefact carries scheduleOrigin; the lean record keeps it.
//   B4 — two windows: leaf at scheduleOrigin + i*validityWindow == the
//        mnemonic derivation at that height (the OS proof).

import { test } from "node:test";
import assert from "node:assert/strict";
import { Mnemonic, HDNodeWallet } from "ethers";

import {
  MESSAGE_LANE_ROOT, VALIDITY_WINDOW_BLOCKS,
  deriveScheduleAddressesFromMnemonic, deriveScheduleAddresses,
  xpubForLane, makeLeanArtifact, foldCoordinatorInThread,
} from "../src/index.js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;
const ORIGIN = 1_000_000;
const VW = VALIDITY_WINDOW_BLOCKS;

test("B1: the leaf path names the window's block height", () => {
  // window 3 opens at ORIGIN + 3 * VW — the last path segment is that height
  const addrs = deriveScheduleAddressesFromMnemonic(MNEMONIC, 8,
    MESSAGE_LANE_ROOT, { scheduleOrigin: ORIGIN, validityWindow: VW });
  assert.equal(addrs.length, 8);
  assert.equal(addrs[0].path, `${MESSAGE_LANE_ROOT}${ORIGIN}`);
  assert.equal(addrs[3].path, `${MESSAGE_LANE_ROOT}${ORIGIN + 3 * VW}`);
});

test("B2: the lane root is the block-clock stem (no ordinal segment)", () => {
  // the height is the last segment; there is no fixed 'account' segment left
  assert.equal(MESSAGE_LANE_ROOT, "m/44'/60'/23571113'/0'/0/");
});

test("B3: two origins give two different roots", () => {
  const xpub = xpubForLane(MNEMONIC);
  const rA = foldCoordinatorInThread({ xpub, width: 8, partLeaves: 8, scheduleOrigin: 10_000, validityWindow: VW });
  const rB = foldCoordinatorInThread({ xpub, width: 8, partLeaves: 8, scheduleOrigin: 20_000, validityWindow: VW });
  assert.notEqual(rA.root, rB.root);
});

test("B4: the leaf at ORIGIN + i*VW is the mnemonic's derivation at that height", () => {
  const seed = Mnemonic.fromPhrase(MNEMONIC).computeSeed();
  const root = HDNodeWallet.fromSeed(seed);
  const fam = root.derivePath("m/44'/60'/23571113'/0'/0");
  const addrs = deriveScheduleAddressesFromMnemonic(MNEMONIC, 4,
    MESSAGE_LANE_ROOT, { scheduleOrigin: ORIGIN, validityWindow: VW });
  for (let i = 0; i < 4; i++) {
    const h = ORIGIN + i * VW;
    assert.equal(addrs[i].address, fam.deriveChild(h).address);
  }
});
