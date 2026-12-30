// succession-library-js — the release configuration and the protocol constants.
//
// Every constant here has a live reader inside this library. Do not add
// SERIAL_SIGN_METHOD, SERIAL_SIGN_TYPED_DATA_METHOD or MESSAGE_LANE_STEM:
// they have no reader here.

/// The measured fold-chunk law: one append ≈ 3.4M gas, DEFAULT_CHUNK = 6 keys
/// ≈ 20M — safe nearly everywhere, no cap probe needed.
export const DEFAULT_CHUNK = 6;

/// The message lane: the first SIX primes distinguish it from the
/// crown/signer lane, whose stem m/44'/60'/235711' (five primes) owns the
/// money path. Message leaves live at m/44'/60'/23571113'/0'/0/<height>,
/// where <height> is the window's opening block (windowStart(i)).
export const MESSAGE_LANE_ROOT = "m/44'/60'/23571113'/0'/0/";

// ---------------------------------------------------------------------------
// RELEASE CONFIGURATION — the numbers a deployment inscribes, declared as one
// config object, from which the named exports below are derived. The library
// is network-agnostic: it names no chain; the caller brings the provider and
// the chain id.
// ---------------------------------------------------------------------------
export const RELEASE_CONFIG = Object.freeze({
  BLOCK_SECONDS: 12,
  VALIDITY_WINDOW_BLOCKS: 4,
  MAX_HEIGHT_AHEAD_BLOCKS: 50400,
  STIPEND_WEI: 30000000000000000n, // 0.03 ETH
});

// The named exports every caller uses, byte-identical to their pre-freeze
// values — now derived from the release configuration so the object above
// is the single declaration and these are its faces.
export const VALIDITY_WINDOW_BLOCKS = RELEASE_CONFIG.VALIDITY_WINDOW_BLOCKS;
export const MAX_HEIGHT_AHEAD_BLOCKS = RELEASE_CONFIG.MAX_HEIGHT_AHEAD_BLOCKS;
export const STIPEND_WEI = RELEASE_CONFIG.STIPEND_WEI;
