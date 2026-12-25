// succession-library-js — the release configuration and the protocol constants.
// Extracted from PQSidecar plugin/src/succession_library.js (Dec 26 2026).
//
// EVERY constant here has a live reader inside this library. Banned (not
// carried, colleague ruling Dec 26): SERIAL_SIGN_METHOD and
// SERIAL_SIGN_TYPED_DATA_METHOD (orphans — no reader), and MESSAGE_LANE_STEM
// (no in-scope reader; only the plugin's ledger lane uses it).

/// The measured fold-chunk law: one append ≈ 3.4M gas, DEFAULT_CHUNK = 6 keys
/// ≈ 20M — safe nearly everywhere, no cap probe needed.
export const DEFAULT_CHUNK = 6;

/// THE message lane (blessed — project ruling, Dec 18 2026): the first SIX
/// primes distinguish it from the crown/signer lane, whose hardened stem
/// m/44'/60'/235711' (five primes) owns the money path. Message leaves live
/// at m/44'/60'/23571113'/0/<index>.
export const MESSAGE_LANE_ROOT = "m/44'/60'/23571113'/0/";

// ---------------------------------------------------------------------------
// RELEASE CONFIGURATION — sepolia-only (policy ruling, Dec 24 2026: the
// plugin's audience is developers, who run their own sepolia nodes; the
// release plugin is SEPOLIA-ONLY, full stop). The numbers a deployment
// inscribes, declared as one config object, from which the named exports
// below are derived. One object, one row, no chain parameter anywhere.
// ---------------------------------------------------------------------------
export const RELEASE_CONFIG = Object.freeze({
  chain: "sepolia",             // the one chain this plugin releases for
  BLOCK_SECONDS: 12,
  VALIDITY_WINDOW_BLOCKS: 4,
  MAX_HEIGHT_AHEAD_BLOCKS: 50400,
  STIPEND_WEI: 30000000000000000n, // 0.03 ETH
  WEEK_BLOCKS: (7 * 86400) / 12,
  // The LOCALNET schedule tree is the fixture the integration ceremony
  // inscribes (test/fixtures/schedule-mock.json): 8 leaves, root
  // 0x2237a291…, window 100, ceiling 1000.
  LOCALNET_FIXTURE_COUNT: 8,
});

// The named exports every caller uses, byte-identical to their pre-freeze
// values — now derived from the release configuration so the object above
// is the single declaration and these are its faces.
export const SEPOLIA_BLOCK_SECONDS = RELEASE_CONFIG.BLOCK_SECONDS;
export const VALIDITY_WINDOW_BLOCKS = RELEASE_CONFIG.VALIDITY_WINDOW_BLOCKS;
export const MAX_HEIGHT_AHEAD_BLOCKS = RELEASE_CONFIG.MAX_HEIGHT_AHEAD_BLOCKS;
export const STIPEND_WEI = RELEASE_CONFIG.STIPEND_WEI;
export const WEEK_BLOCKS = RELEASE_CONFIG.WEEK_BLOCKS;
export const LOCALNET_FIXTURE_COUNT = RELEASE_CONFIG.LOCALNET_FIXTURE_COUNT;

// The courier: the wallet's ORDINARY Ethereum account (project ruling,
// Dec 19: "the ethereum standard HDPath is paying for this transaction").
export const COURIER_PATH = "44'/60'/0'/0/0";
