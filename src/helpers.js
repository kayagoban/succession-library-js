// succession-library-js — the small chain helpers that ship with the sign
// path: the underfunding check and the gas estimator.
// Extracted from PQSidecar plugin/src/succession_library.js (Dec 26 2026).

import { ethers, JsonRpcProvider } from "ethers";

// ---- underfunding check (-designed warnings, Dec 14 2026) -------
// Shared by the confirm window's pre-warning and the harness (one source of
// truth — never a copy). Chain values only: stipend read from the contract
// (keccak selector, never typed), gas estimated as the crown pays it (the
// wallet guards msg.sender, so zero-address estimation reverts — verified
// on-chain Dec 15). Returns the numbers; the caller renders the policy.
export async function underfundCheck(provider, wallet, spentWei = 0n) {
  const enc = (sig) => new ethers.Interface(["function stipend() view returns (uint256)"]).encodeFunctionData(sig, []);
  const stipendWei = BigInt(await provider.call({ to: wallet, data: enc("stipend") }));
  const signerHex = await provider.call({
    to: wallet,
    data: new ethers.Interface(["function signer() view returns (address)"]).encodeFunctionData("signer", []),
  });
  const crown = ethers.getAddress("0x" + signerHex.slice(26));
  let gasWei = 0n;
  try {
    const gasEst = await provider.estimateGas({ from: crown, to: wallet, data: "0x", value: 0n });
    gasWei = BigInt(gasEst) * 2n; // headroom: this send + the next succession's gas
  } catch {}
  const bal = BigInt(await provider.getBalance(wallet));
  return {
    balance: bal,
    stipend: stipendWei,
    gasHeadroom: gasWei,
    after: bal - spentWei,
    needed: stipendWei + gasWei,
    underfunded: (bal - spentWei) < (stipendWei + gasWei),
    crown,
  };
}

/// Estimate the gas limit with +30% headroom, falling back to a safe default.
/// "estimate never hand-roll" (project ruling).
export async function estimateGasLimit(provider, txish, log, fallback = 300000n) {
  try {
    const est = await provider.estimateGas({
      from: txish.from, to: txish.to, data: txish.data, value: txish.value,
    });
    const limit = (BigInt(est) * 13n) / 10n;
    log(`gas: estimated ${BigInt(est)}, using ${limit} (+30% headroom)`);
    return limit;
  } catch (e) {
    log(`gas estimation failed (${e?.shortMessage || e?.message || String(e)}) - falling back to ${fallback}`);
    return fallback;
  }
}

/// The provider seam for the internal sign pipeline: `cfg.provider` is the
/// test seam (the nets inject a shim; production never sets it). NOT
/// exported from the barrel — the survey ruled makeProvider a caller's
/// concern ("the caller brings their own provider"); this is the private
/// seam the shared pipeline uses when it is handed a cfg.
export function makeProvider(cfg) {
  if (cfg?.provider) return cfg.provider;
  return new JsonRpcProvider(cfg.RPC, cfg.CHAIN_ID, { staticNetwork: true });
}
