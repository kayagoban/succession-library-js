// succession-library-js — the message-lane derivations (device, mnemonic,
// streaming, chunked), the xpub forge, and the courier address.
// Extracted from PQSidecar plugin/src/succession_library.js (Dec 26 2026).

import { HDNodeWallet, Mnemonic } from "ethers";
import { MESSAGE_LANE_ROOT, COURIER_PATH, VALIDITY_WINDOW_BLOCKS, SEPOLIA_BLOCK_SECONDS } from "./config.js";

export { MESSAGE_LANE_ROOT, COURIER_PATH };

/// Device-agnostic derivation. `device.getAddress(path) -> address` — the
/// same contract mock-device and the Ledger adapter both speak.
/// (project ruling, Dec 15: the DEVICE ADAPTER is injected at every call
/// site; the pipeline never imports WebUSB itself.)
export async function deriveScheduleAddresses(device, count, laneRoot = MESSAGE_LANE_ROOT) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const path = `${laneRoot}${i}`;
    out.push({ path, address: await device.getAddress(path) });
  }
  return out;
}

/// Convenience: mnemonic-based derivation via ethers HD (script/test use).
/// NOT the production path — production harvests from the Ledger; this
/// exists so tests and localnet ceremonies share one code path shape.
export function deriveScheduleAddressesFromMnemonic(mnemonic, count, laneRoot = MESSAGE_LANE_ROOT) {
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(mnemonic).computeSeed());
  const out = [];
  for (let i = 0; i < count; i++) {
    const path = `${laneRoot}${i}`;
    out.push({ path, address: root.derivePath(path).address });
  }
  return out;
}

/// CHUNKED, YIELDING derivation (Dec 19 — the CPU loop): a plain for-loop
/// over 657,000 derivePath calls freezes the popup's only thread. This
/// version derives in chunks and awaits a macrotask between them, so the UI
/// paints, the progress bar moves, and the event loop breathes. Same
/// addresses, same order — only the pacing.
export async function* deriveScheduleAddressesStream(
  mnemonic, count, { laneRoot = MESSAGE_LANE_ROOT, yieldEvery = 250, yieldFn = null, onProgress = null } = {}
) {
  // THE STREAMING DERIVE (project order, Dec 19 — "why wait until we have
  // all the addresses to start folding? we shouldn't"): same hoisted-parent
  // walk as the chunked derive, but YIELDS each address as it is mined
  // instead of materializing the full array first. The fold consumes leaves
  // as they are produced — the two phases overlap, the barrier is gone.
  // (Path segments are COMPUTED from decimal — BOGEYS: `0x80000000|v`,
  // never transcribed hex; the trailing 0 segment is NOT hardened.)
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(mnemonic).computeSeed());
  const m = laneRoot.match(/^m\/(.+)\/$/);
  if (!m) throw new Error("deriveScheduleAddressesStream: unparsable laneRoot " + laneRoot);
  const nums = m[1].split("/").map((seg) => {
    const hard = seg.endsWith("'");
    const v = parseInt(seg, 10);
    if (!Number.isFinite(v)) throw new Error("deriveScheduleAddressesStream: bad lane segment " + seg);
    return hard ? (0x80000000 | v) >>> 0 : v;
  });
  let parent = root;
  for (const n of nums) parent = parent.deriveChild(n);
  const yieldNow = yieldFn || (() => new Promise((r) => setTimeout(r, 0)));
  for (let i = 0; i < count; i++) {
    const path = `${laneRoot}${i}`;
    yield { path, address: parent.deriveChild(i).address };
    if ((i + 1) % yieldEvery === 0) {
      onProgress?.({ phase: "derive", done: i + 1, total: count });
      await yieldNow(); // yield to the event loop: the fold's awaits interleave here
    }
  }
  onProgress?.({ phase: "derive", done: count, total: count });
}

// Backward shim: the chunked derive is now the stream collected. Same
// signature, same output, same callers — no behavior change.
export async function deriveScheduleAddressesChunked(
  mnemonic, count, { laneRoot = MESSAGE_LANE_ROOT, chunkSize = 250, onProgress = null, yieldFn = null } = {}
) {
  const out = [];
  for await (const leaf of deriveScheduleAddressesStream(mnemonic, count, { laneRoot, yieldEvery: chunkSize, yieldFn, onProgress })) {
    out.push(leaf);
  }
  return out;
}

/// A year's worth of message-key addresses at the Sepolia cadence.
/// SEPOLIA-ONLY. The one-week test horizon (Dec 19).
export function deriveCountForSepolia() {
  // ONE-WEEK RUNWAY FOR TESTING (project order, Dec 19 — "set the leaves
  // back to 1 week's worth and let's move on to other testing"): 12,600
  // addresses, ~35 s at the measured 355 addr/s. The FOUR-MONTH ruling
  // (below) stands for PRODUCTION; this test horizon keeps walks brisk.
  // (commented: the 4-month line) return Math.round((120 * 24 * 3600) / (VALIDITY_WINDOW_BLOCKS * SEPOLIA_BLOCK_SECONDS));
  return Math.round((7 * 24 * 3600) / (VALIDITY_WINDOW_BLOCKS * SEPOLIA_BLOCK_SECONDS));
}

// ---------------------------------------------------------------------------
// V-c. THE XPUB FORGE — mnemonic → the lane's stem xpub (Dec 19). The xpub
// AT THE LAST HARDENED SEGMENT of the lane; account 0 and the leaf index
// stay non-hardened children (the §V lane-shape law).
// ---------------------------------------------------------------------------
export function xpubForLane(mnemonic, laneRoot = MESSAGE_LANE_ROOT) {
  const m = laneRoot.match(/^m\/(.+)\/$/);
  if (!m) throw new Error("xpubForLane: unparsable laneRoot " + laneRoot);
  const segs = m[1].split("/");
  // find the LAST HARDENED segment — the xpub is cut there
  let lastHard = -1;
  segs.forEach((s, i) => { if (s.endsWith("'")) lastHard = i; });
  if (lastHard < 0) throw new Error("xpubForLane: no hardened segment in " + laneRoot);
  const stem = "m/" + segs.slice(0, lastHard + 1).join("/");
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(mnemonic).computeSeed());
  return root.derivePath(stem).neuter().extendedKey;
}

/// The COURIER address for a mnemonic (Dec 20, funding-gate ruling): the
/// canonical Ethereum HDPath (COURIER_PATH) account — the signer of the
/// deployment tx and the source of its fees. Derived at runtime, never
/// typed (transcription law).
export function courierAddress(mnemonic, path = COURIER_PATH) {
  const root = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(mnemonic).computeSeed());
  return root.derivePath(path).address;
}


// ---------------------------------------------------------------------------
// The xpub forge's companions: the provenance gate and the fast node.
// ---------------------------------------------------------------------------

/**
 * Provenance gate: verify the client derivation against the device before
 * trusting a whole mined schedule. Derive the first LEAF-COUNT leaves
 * client-side, then read the same count from the device directly and
 * compare. Any mismatch throws — never mine 657k on a wrong parent.
 * (deviceAdapter: { getAddress(path) -> address checksummed })
 */
export async function verifyParentNode(node, deviceAdapter, leafCount = 3, log = () => {}) {
  const fam = node.deriveChild(0);
  for (let i = 0; i < leafCount; i++) {
    const path = `${MESSAGE_LANE_ROOT}${i}`;
    const devAddr = (await deviceAdapter.getAddress(path)).toLowerCase();
    const mine = fam.deriveChild(i).address.toLowerCase();
    if (mine !== devAddr) {
      throw new Error(
        `Parent-node provenance FAILED at leaf ${i}: browser ${mine} ≠ device ${devAddr} ` +
        `(path ${path}). Refusing to mine a schedule from this parent.`);
    }
  }
  log(`parent node verified against device on ${leafCount} leaves ✓`);
  return true;
}

/**
 * Serialize (publicKey, chainCode) into a canonical BIP-32 xpub string that
 * ethers' HDNodeWallet.fromExtendedKey accepts. The key embedded in an xpub
 * MUST be the 33-byte COMPRESSED form (canonical BIP-32 serialization — a
 * 65-byte uncompressed key embedded here makes the payload the wrong length
 * and every decoder rejects it; the bench page got away with non-canonical
 * bytes only because ethers' UMD parser tolerated them). publicKeyHex may be
 * uncompressed 65-byte (Ledger shape) or compressed 33-byte (ethers shape);
 * both are normalized to compressed first. chainCode is 32-byte hex.
 * Header fields (depth/fingerprint/index) are zeroed: they are cosmetic for
 * derivation — ethers uses only (publicKey, chainCode) to make children.
 */
export function encodeXpub(publicKeyHex, chainCodeHex, sha256, SigningKey) {
  let pub = publicKeyHex.startsWith("0x") ? publicKeyHex : "0x" + publicKeyHex;
  // normalize to COMPRESSED 33 bytes (0x02/0x03 prefix)
  if (pub.length === 132) pub = SigningKey.computePublicKey(pub, true);      // 65B → 33B
  if (pub.length !== 68 || !(pub.startsWith("0x02") || pub.startsWith("0x03")))
    throw new Error("expected a secp256k1 public key (compressed 33B or uncompressed 65B)");
  const cc = hexToBuf(chainCodeHex);
  if (cc.length !== 32) throw new Error("expected 32-byte chain code");
  // [version 0x0488B21E][depth 4B][fingerprint 4B][child index 4B]
  const head = new Uint8Array([0x04,0x88,0xB2,0x1E, 4, 0,0,0,0, 0,0,0,0]);
  const pk = hexToBuf(pub);
  const payload = concatU8(head, cc, pk);
  // checksum = first 4 bytes of double-SHA256 (sha256 injected so this
  // stays sync and works with ethers' pure-JS hasher in any context)
  const chk = hexToBuf(sha256(sha256("0x" + toHex(payload))).slice(2)).slice(0, 4);
  const full = concatU8(payload, chk);
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + toHex(full)), s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of full) { if (b === 0) s = "1" + s; else break; }
  return s;
}

/**
 * The fast node: (parentPubKey, chainCode) → an HD node whose
 * .deriveChild(0).deriveChild(i).address yields leaf i's address.
 * Accepts compressed (33B, ethers-neutered wallets) or uncompressed (65B,
 * Ledger) key hex; encodeXpub normalizes to the canonical compressed form.
 * sha256 must be ethers.sha256 (sync, hex-string in/out).
 */
export function makeFastNode(publicKeyHex, chainCodeHex, HDNodeWallet, sha256, SigningKey) {
  const xpub = encodeXpub(publicKeyHex, chainCodeHex, sha256, SigningKey);
  return HDNodeWallet.fromExtendedKey(xpub);
}

// -- private byte helpers ----------------------------------------------------
function hexToBuf(hex) {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const a = new Uint8Array(h.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16);
  return a;
}
function toHex(u8) { return [...u8].map(b => b.toString(16).padStart(2, "0")).join(""); }
function concatU8(...arrs) {
  const len = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
