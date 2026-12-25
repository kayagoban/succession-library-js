# succession-library-js

The protocol core of the Succession wallet: a **schedule** of one-time
message keys derived from one extended key, the fold that commits them to a
single root, and the signature that proves a message was signed by the key
that owns the current **window** — without the signer ever touching the
schedule's private material.

A signer derives a long lane of addresses from a wallet's key
(`m/44'/60'/23571113'/0/0…`), folds them into a Merkle Mountain Range and
commits its root on-chain. Each address is used for exactly one window of
blocks and then abandoned, so a leaked key is worth nothing after its window.
To sign a message the wallet proves the current window's key is in the tree
and signs a height-bound digest with it; a verifier checks the inclusion
proof against the committed root and recovers the signer from the digest.

The library is the JavaScript reference implementation of that protocol. It
carries the lane derivation, the schedule fold (sequential and in parallel
workers), the lean artifact that keeps the schedule as a ~1 KB record, and
the signing pipeline that produces the blob a verifier checks.

`npm test` runs 65 tests over 9 files (lane derivation, folding, the artifact
shape, the sign pipeline, the parallel proof against the serial one, and the
digest/window twins against the contract).

## Install and test

```bash
npm install       # pulls ethers (^6) and mmr-js (the MMR dialect, from github)
npm test          # 65 tests
```

Installed straight from github:

```bash
npm i github:kayagoban/succession-library-js
```

```js
import { mineFromXpub, makeLeanArtifact, serialSignPersonal } from "succession-library-js";
```

## Credits and provenance

The Merkle Mountain Range construction the schedule folds into is
[wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr) (MIT,
© 2019 Wanseob Lim) as carried by its JavaScript port, `mmr-js`
(https://github.com/kayagoban/mmr-js). This library depends on that package
and re-exports its dialect; it does not copy it.

The Succession protocol itself — the lane shape, the schedule fold, the
lean artifact, the serial window-bound signature — is documented by the
contracts it verifies against (SerialSigner.sol and the SerialRootBuilder
oracle's `computeRoot`) and by the tests in `test/`.

Licences: the additions here are dedicated to the public domain (CC0,
`LICENSE`), with the `mmr-js`-derived surface under the MIT of the port
(`LICENSE-MMR`). `package.json` declares `(MIT OR CC0-1.0)`.

## The shape of the protocol

Read this first; the API below assumes it.

1. **The lane.** Message keys live at `m/44'/60'/23571113'/0/<i>` — the
   fully hardened stem ends at the account, and leaf *i* is a non-hardened
   child (so an xpub at the stem derives every leaf without the secret).
   `MESSAGE_LANE_ROOT` is that path.
2. **The schedule.** Leaves 0…width-1 become one Merkle Mountain Range:
   leaf *i*'s data is `keccak256(abi.encode(address_i))`, folded in the
   `mmr-js` dialect, and the root is `peakBagging(width, peaks)`.
3. **The window.** Block height *h* belongs to window
   `(h − birthHeight) / validityWindow` — a 0-based index into the lane.
   The key for the window is the leaf at that ordinal.
4. **The serial signature.** The signer signs `serialDigest(height, message)`
   — `keccak256(abi.encode("SerialSigner", uint64 height, bytes32 message))`
   — with the window's key. The blob is
   `(height, serialKey, signature, leafNode, width, siblings, peaks)`
   ABI-encoded in that order; the leaf's inclusion proof ties `serialKey`
   into the committed root, and `leafNode` is the 1-based leaf position.
5. **Three gates on `height`.** A sign request is refused unless
   `height ≥ birthHeight` (lower bound), `height ≤ block.number + maxHeightAhead`
   (the ceiling policy), and the window the height names is the window now
   open. The chain enforces the same three.

`serialDigest` (the identifier `"SerialSigner"`) and `peakBagging` are the
two places the JavaScript must agree with the Solidity, byte for byte.

## API (64 names)

Each entry gives the function's role and its practical use; the module's
name in each heading heads the source file the entry lives in.

### Configuration — `src/config.js`

#### `RELEASE_CONFIG`
The deployment's numbers, frozen in one object: `chain` (sepolia),
`BLOCK_SECONDS` (12), `VALIDITY_WINDOW_BLOCKS` (4), `MAX_HEIGHT_AHEAD_BLOCKS`
(50400), `STIPEND_WEI` (0.03 ETH), `WEEK_BLOCKS` (50400), plus the localnet
fixture width. Read a number here rather than typing it.

#### `MESSAGE_LANE_ROOT`
`"m/44'/60'/23571113'/0/"` — the message lane's path prefix. The bank of
keys this protocol signs with, and the source of every leaf.

#### `VALIDITY_WINDOW_BLOCKS`, `SEPOLIA_BLOCK_SECONDS`, `MAX_HEIGHT_AHEAD_BLOCKS`, `STIPEND_WEI`, `WEEK_BLOCKS`, `LOCALNET_FIXTURE_COUNT`
The named faces of `RELEASE_CONFIG`, the ones callers actually use: the
window length, the block cadence, the ceiling, the stipend, a week at the
Sepolia cadence, and the 8-leaf localnet fixture width.

#### `DEFAULT_CHUNK`
`6` — the measured fold-chunk law: one append is ~3.4M gas, six keys ~20M.
The default `chunkSize` of the fold.

#### `COURIER_PATH`
`"44'/60'/0'/0/0"` — the ordinary Ethereum account that pays for the
deployment transaction.

### Lanes — derivation, `src/lanes.js`

#### `deriveScheduleAddresses(device, count, laneRoot?)`
Derives the first `count` addresses of the lane through a device adapter
(`device.getAddress(path) → address`) — the hardware path. Returns
`[{path, address}]`. The adapter is injected; this library never touches
WebUSB.

#### `deriveScheduleAddressesFromMnemonic(mnemonic, count, laneRoot?)`
The same list derived from a mnemonic with ethers' HD walk — the script
path and tests; production harvests from the device.

#### `deriveScheduleAddressesStream(mnemonic, count, opts?)`
An async generator yielding `{path, address}` one at a time, yielding to the
event loop every `yieldEvery` (default 250) addresses. This is what lets the
fold start at leaf 0 instead of waiting for the whole list.

#### `deriveScheduleAddressesChunked(mnemonic, count, opts?)`
The stream collected into an array. Same signature, same output.

#### `deriveCountForSepolia()`
A week of windows at the Sepolia cadence: 12,600 addresses (the testing
horizon; the four-month figure for production sits beside it in the source,
commented out).

#### `xpubForLane(mnemonic, laneRoot?)`
The lane **stem** xpub: the extended key at the last hardened segment. An
xpub cannot derive hardened children, so the stem is where the export ends —
account 0 and the leaf index stay non-hardened, derivable from it.

#### `courierAddress(mnemonic, path?)`
The courier account's address (the payer of the deployment transaction),
derived at runtime rather than typed.

#### `verifyParentNode(node, deviceAdapter, leafCount?, log?)`
The provenance gate: derive the first `leafCount` (default 3) leaves from the
node and confirm each against the device adapter's `getAddress`. Throws on
the first disagreement ("refusing to mine a schedule from this parent"), and
returns `true` when all agree.

#### `encodeXpub(publicKeyHex, chainCodeHex, sha256, SigningKey)` / `makeFastNode(...)`
The xpub encoder and the fast node wrapper — the pieces of the `xpubForLane`
walk that a device-driven export needs, exported for that caller's reuse.

### Mining a schedule — `src/mine.js`

#### `mineFromXpub(provider, computeRootAddress, xpub, opts?)`
**The one-call mine: xpub in, artifact out.** Streams the lane's addresses
through the on-chain `computeRoot` oracle in `chunkSize` chunks (the oracle
is a SerialRootBuilder or the SuccessionRegistry — the contract IS the
reference, no Merkle math lives here), folding as it derives. Requires
`count`; optional `onDeviceCheck` (the provenance gate, first three leaves),
`onProgress`, `abortSignal`, `rpcUrl`, `chunkSize`. Returns the artifact
plus `durationMs`.

#### `mineSchedule(provider, computeRootAddress, mnemonic, opts?)`
The mnemonic-driven mine: the same fold over the lane's addresses derived
from the mnemonic. Requires `count` (`LOCALNET_FIXTURE_COUNT` or
`deriveCountForSepolia()`); same options.

#### `buildScheduleArtifact(provider, computeRootAddress, derivedAddresses, opts?)`
The fold itself, taking already-derived addresses (an array or a stream) and
driving the oracle chunk by chunk. Returns
`{ version, lane, birthHeight, root, width, peaks, addresses, paths, … }`.

#### `graftArtifact(provider, computeRootAddress, currentArtifact, newAddresses, opts?)`
The graft dry-run: folds a **bounded** new batch onto an existing artifact and
records both roots (what the wallet's root was, what it becomes). Refuses a
batch larger than one transaction. A staleness guard (`walletAddress`) checks
the artifact's root against the live `serialRoot()` first.

### The lean artifact — `src/artifact.js`

The schedule is remembered as its **derivation**, not its derived list: one
xpub, the width, the peaks, the root — ~1 KB at any width, against ~138 MB
for a year's address list (which will not fit in a browser's storage).

#### `makeLeanArtifact({ lane?, stemXpub, width, peaks, root, subSummits? })`
Builds the lean record `{version, kind:"lean", lane, stemXpub, width, peaks,
root, birthHeight}` from a mine's outputs. Validates: an xpub string, a
positive width, `peaks.length === numOfPeaks(width)`, a root. `subSummits`
(the mine's per-part summits) is optional and travels with the record.

#### `leanLeafAddress(lean, i)`
Address *i* of the schedule — derived from `stemXpub` at ~0.84 ms, never read
from a list. This is the one derivation the sign path needs for window *i*.

#### `leanLeafDataAt(lean)`
A lazy leaf-data accessor `leafAt(i)` — the function `partialMountain`
accepts when no array exists. Each call is one child-key step plus the address
recipe.

#### `anchorArtifact(provider, walletAddress, lean)`
The integrity anchor: `peakBagging(lean.width, lean.peaks)` must equal the
live `serialRoot()` on-chain. One `eth_call` and a handful of local hashes —
call before any proof work at sign time. Throws with both roots if they
disagree.

#### `parseArtifact(text)` / `serializeArtifact(artifact)`
The round-trip: JSON out, wrapped and validated back in. A lean record
without `stemXpub` is refused on parse.

### The serial signature — `src/sign.js`

#### `serialSignPersonal(pc, cfg, log, DEVICE, artifact, birthHeight, validityWindow?, buildProof?)`
The personal-lane entry point. `pc = { messageHex, height }` where
`messageHex` is the message's bytes as hex without `0x` (hashed once with
`keccak256`). Runs the shared pipeline: anchor → ceiling → window → key →
proof → digest → device → blob. Returns `{blob, encoded}`. `cfg` carries
`{ RPC, CHAIN_ID, WALLET, MNEMONIC, provider? }` — `provider` is the test
seam. `DEVICE.signSerialDigest(path, digest)` returns the serialized
signature (the hardware or software lane's primitive).

#### `serialSignTypedData(pc, cfg, log, DEVICE, artifact, birthHeight, validityWindow?, buildProof?)`
The EIP-712 sibling: `pc = { typedData: {types, primaryType, domain,
message}, height }`. The wallet computes `TypedDataEncoder.hash(...)` and
passes that bytes32 into the same pipeline. Everything after the digest is
identical to the personal lane.

#### `serialProof(artifact, ordinal, {log}?)`
The default proof builder: `partialMountain` over the artifact's tree at
`ordinal` (1-based). Lean artifacts get the lazy leaf-data getter; fat
artifacts map their address list up front. Returns
`{leafPosition, summitPosition, summitHash, siblings}`.

#### `makeProofBuilder(pool)`
Wraps a parallel proof pool as a `buildProof` for `serialSignPersonal` /
`serialSignTypedData`. Two pool shapes: `{proof: fn}` (a remote call — the
offscreen handler, a test closure) or `{spawn, workerUrl, …}` (a local pool,
`parallelProof`'s own options). Returns `(artifact, ordinal, {emit, log}) →
proof` — same shape as `serialProof`, bit-for-bit.

#### `serialDigestJS(height, message)`
The digest a message key signs: `keccak256(abi.encode("SerialSigner", uint64
height, bytes32 message))`. Byte-identical to the contract's
`serialDigest` — the interop must.

#### `windowOfJS(height, birthHeight, validityWindow)`
The window a height names: `(height − birthHeight) / validityWindow` in
uint64 arithmetic (BigInt division). Truncates negatives toward zero — the
caller must check the lower bound.

#### `ceilingCheck(provider, wallet, height)`
The live policy read: `{ ok, height, current, maxAhead }` from
`block.number` and the wallet's `maxHeightAhead()`. `ok` is
`height ≤ current + maxAhead`. The caller renders the refusal.

#### `CEILING_REFUSAL`
The policy message, verbatim.

### Proofs — the fold engine, `src/fold-coordinator.js` + `src/fold-range.js`

#### `foldCoordinator(opts)`
**The parallel mine.** Spawns a capped pool of workers, dispatches the
width's decomposition as leaf ranges, collects each part's summit by id and
merges the chain with `mergeState`. `opts = { spawn, workerUrl, xpub, width,
subSize?, cap?, partLeaves?, onSummit? }` — `spawn(workerUrl)` returns a
browser-shaped handle `{postMessage, onmessage, onerror, terminate}` (the
caller brings the spawner: `nodeWorkerSpawner` for Node, a `Worker` wrapper
for the browser). Returns `{root, width, peaks, subSummits}` — the same
triple the oracle produces. Workers derive their own leaves; only 32-byte
summits cross the wire.

#### `nodeWorkerSpawner(url)`
The Node adapter for `foldCoordinator` / `parallelProof`: a
`worker_threads` Worker wrapped in the browser-shaped handle. Nets only —
production imports `foldCoordinator`, not this.

#### `foldRange({ xpub, startIdx, endIdx, subSize?, targetOrdinal?, onProgress? })`
**The worker's engine.** Folds one part — `[startIdx, endIdx)` — by
deriving its leaves locally and folding in `subSize` (default 1024)
sub-chunks, merging pairwise. Returns `{root, width, peaks, summitHash}`
(plus `localPath` when `targetOrdinal` is given). Pure: no RPC, no storage,
no timers.

#### `parallelProof(opts)`
**The drop-in replacement for `partialMountain` on the sign path**: same
inputs (`xpub, width, ordinal, peaks`), same output shape. Splits the
covering mountain into aligned sub-mountains, runs each as a derivation job,
stitches the siblings and seals the climb on the stored peak.
`opts = { spawn, workerUrl, xpub, width, ordinal, peaks, subSize?,
subsPerMountain?, cap?, subSummits?, fineSplit?, onProgress?, onStage? }`.
The `subSummits` an artifact carries are read in place of re-folding.

#### `stitchSiblings({ localPath, subSummitPos, subs, summitPos, baseLeaf? })`
The read-path stitcher: from the target sub-mountain's local path, the
sub-summits and the mountain's summit, assemble the global sibling array in
Solidity order — `siblings[i]` the sibling at height `i+1` going up.

#### `verifyStitched({ leafOrdinal, leafDataHash, siblings, peak })`
The parallel path's seal: climb the leaf up the stitched siblings and require
it to land on the stored peak. A wrong stored sub-summit or peak fails the
seal loudly.

#### `clampFineSplit(want, span)`
The worker count clamped to what an entry's geometry allows: a power of two
dividing the span, slice ≥ 2 leaves.

### Helpers — `src/helpers.js`

#### `underfundCheck(provider, wallet, spentWei?)`
The underfunding check: reads the wallet's `stipend()` and `signer()`,
estimates the crown's gas, and returns the numbers
`{balance, stipend, gasHeadroom, after, needed, underfunded, crown}` — the
caller renders the policy. Chain values only; the selector is never typed by
hand.

#### `estimateGasLimit(provider, txish, log, fallback?)`
Gas limit with +30% headroom, falling back to `fallback` on a failed estimate.

### The MMR dialect — re-exported from `mmr-js`

The schedule is an MMR; the proof functions below are the `mmr-js` dialect
re-exported from the barrel. Their full description lives in that
repository's README.

Structure: `heightAt(index)`, `getChildren(index)`, `isLeaf(index)`,
`getSize(width)`, `getLeafIndex(width)`, `numOfPeaks(width)`,
`getPeakIndexes(width)`, `mountainHeight(size)`.

Hashing: `hashLeaf(index, dataHash)`, `hashBranch(index, left, right)`,
`peakBagging(width, peaks)`.

Proofs and bulk build: `partialMountain(scheduleData, ordinal, peaks)`,
`climbUpFromLeaf(leafOrdinal, leafDataHash, siblings, expectedPeakHash)`,
`buildChunk(leafData, shift?)`, `mergeState(width, peaks, summitHash,
chunkLeaves, baseShift?)`, `decompose(width)`, `pyramidFold(leafData)`.

## Getting a genesis root

The genesis mine builds the schedule from an extended key and commits its
root. The fold is driven by the contract's own `computeRoot` oracle — you
pass a provider and the oracle's address (a `SerialRootBuilder` on the chain),
and the library does the chunking.

```js
import { JsonRpcProvider } from "ethers";
import { mineFromXpub, xpubForLane, MESSAGE_LANE_ROOT, LOCALNET_FIXTURE_COUNT } from "succession-library-js";

const provider = new JsonRpcProvider("https://rpc.sepolia.org");
const xpub = xpubForLane(mnemonic);                       // the lane stem xpub

const artifact = await mineFromXpub(provider, ORACLE_ADDRESS, xpub, {
  count: LOCALNET_FIXTURE_COUNT,                          // the caller owns the horizon
  onProgress: ({ phase, done, total }) => console.log(phase, done, total),
});
console.log(artifact.root, artifact.width, artifact.peaks);
```

The mnemonic form (`mineSchedule`) does the same with the secret in hand.
Whatever you mined, the **root** and **width** are what the deployment
inscribes on-chain (`initialize` / `serialRoot`), and `birthHeight` is
stamped when the deployment lands.

## Storing the artifact for later signing

The schedule memory is the **lean artifact**: the derivation, not the list.
Persist its JSON — it is ~1 KB at any width.

```js
import { makeLeanArtifact, serializeArtifact, parseArtifact, xpubForLane } from "succession-library-js";

const lean = makeLeanArtifact({
  lane: MESSAGE_LANE_ROOT,
  stemXpub: xpubForLane(mnemonic),
  width: artifact.width, peaks: artifact.peaks, root: artifact.root,
  subSummits: artifact.subSummits ?? null,               // optional, from a parallel mine
});
const stored = serializeArtifact(lean);                  // write this JSON
const back = parseArtifact(stored);                      // read it back later
```

What the record carries: `lane`, `stemXpub`, `width`, `peaks`, `root`,
`birthHeight`. Addresses are derived on demand
(`leanLeafAddress(lean, w)`, ~0.84 ms) and never stored.

## Signing a message — the serial path

```js
import { serialSignPersonal, serialDigestJS, VALIDITY_WINDOW_BLOCKS } from "succession-library-js";

const height = birthHeight + 2 * VALIDITY_WINDOW_BLOCKS + 1;   // window 2 is open
const pc = { messageHex: "68656c6c6f", height };               // "hello" as bytes, no 0x

const cfg = { RPC, CHAIN_ID, WALLET, MNEMONIC };             // the wallet + mnemonic
const DEVICE = {                                              // the signing primitive
  getAddress: async (path) => ...,
  signSerialDigest: async (path, digest) => ...,              // the device signs the digest
};

const { blob, encoded } = await serialSignPersonal(
  pc, cfg, console.log, DEVICE, lean, birthHeight, VALIDITY_WINDOW_BLOCKS);

// blob = { height, serialKey, signature, leafNode, width, siblings, peaks }
// encoded = the ABI encoding of that struct, in the contract's order
```

`serialSignPersonal` runs the whole gate before the device is asked:
anchor the artifact to the live root, check the ceiling, derive the window,
derive its key, build the proof, compute the digest, sign. The device is
consulted only if every gate passes. The typed-data lane is the same call:

```js
const { encoded } = await serialSignTypedData(
  { typedData: { types, primaryType, domain, message }, height },
  cfg, console.log, DEVICE, lean, birthHeight);
```

`serialDigestJS(height, message)` is the digest the key signs and
`serialSignPersonal`'s `buildProof` argument (the last one) is where a
different proof source plugs in — see below.

## Signing with workers — the parallel proof

On a large schedule, `partialMountain` (the serial proof builder) re-folds the
target's whole mountain: expensive at 2^21 leaves. `parallelProof` does the
same work in aligned sub-mountains spread over worker threads, and the
artifact's stored `subSummits` let most of them be answered from storage
instead of folded. The result is the same proof — bit-for-bit — and therefore
the same blob.

Workers speak one contract: `foldRange({xpub, startIdx, endIdx, subSize,
targetOrdinal})` in, `{ok, summitHash, localPath?}` out.

```js
// chunk-worker.js (browser Worker) / chunk-worker.cjs (Node worker_threads)
// receives {xpub, startIdx, endIdx, subSize, targetOrdinal} and answers with
// foldRange's result:
const { parentPort } = require("node:worker_threads");
parentPort.on("message", async (msg) => {
  const { foldRange } = await import("succession-library-js");
  try {
    const r = await foldRange(msg);
    parentPort.postMessage({ id: msg.id, ok: true, summitHash: r.summitHash,
      width: String(r.width), ...(r.localPath ? { localPath: r.localPath } : {}) });
  } catch (e) { parentPort.postMessage({ id: msg.id, ok: false, error: e.message }); }
});
```

Then wire a pool into the same sign call — the proof builder is the only
argument that changes:

```js
import { nodeWorkerSpawner, makeProofBuilder, serialSignPersonal } from "succession-library-js";

const spawn = nodeWorkerSpawner(workerPath);                      // Node
// Browser: spawn = async () => new Worker(chunkWorkerUrl) wrapped as
// {postMessage, onmessage, onerror, terminate}

const buildProof = makeProofBuilder({ spawn, workerUrl: workerPath, subSize: 1024, subsPerMountain: 8 });
const { blob, encoded } = await serialSignPersonal(
  pc, cfg, log, DEVICE, lean, birthHeight, VALIDITY_WINDOW_BLOCKS, buildProof);
```

The parallel path is used only when the artifact is **lean** (it needs the
stem xpub). `makeProofBuilder` accepts an already-made pool
(`{proof: fn}` — an offscreen handler, a test closure) or the local pool
options above. Use the parallel builder when the schedule is big enough that
the serial fold would exceed the window.

### What parallelism buys

The fold is the only parallel work — the merge is serial and cheap (one
`mergeState` per part, a few hash calls). The cost of a worker is its
startup, so a pool is paid for by the width: on the developer's machine the
sequential oracle-bound mine is the reference until a month's worth of
leaves (54,000), past which the worker pool is the path taken. The numbers
that justify this are in the host project's notes; the library itself only
promises that the parallel result is the same root and the same proof.
`parallelProof` returns `{leafPosition, summitPosition, summitHash,
siblings}` exactly as `partialMountain` does, whichever path is taken.

### Two requirements for the parallel path

1. **The alignment law.** Part boundaries must coincide with the binary
   decomposition of the total width (a power-of-two multiple of the part).
   A part that straddles a mountain boundary builds a different structure
   and the composed root will not equal the sequential one. The coordinator
   and `foldRange` enforce it; callers supplying their own part lists must
   satisfy it.
2. **The proof continuity rule.** The stitched siblings are the target
   sub-mountain's local path followed by one neighbouring summit per merge
   level; above the covering mountain the other peaks ride the blob's `peaks`
   array. `stitchSiblings` implements it, `verifyStitched` seals it.

## A worked example: commit, prove, verify (offline)

The same path with no RPC: fold the lane's addresses into a root, build the
lean record, and recover the signer from the digest.

```js
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  deriveScheduleAddressesFromMnemonic, xpubForLane, MESSAGE_LANE_ROOT,
  makeLeanArtifact, leanLeafAddress, peakBagging,
  getPeakIndexes, hashLeaf, hashBranch, getSize, getLeafIndex, heightAt, getChildren,
  serialDigestJS, windowOfJS, VALIDITY_WINDOW_BLOCKS, LOCALNET_FIXTURE_COUNT,
} from "succession-library-js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;

// 1. The leaves: the lane's addresses, data-hashed.
const leaves = deriveScheduleAddressesFromMnemonic(MNEMONIC, LOCALNET_FIXTURE_COUNT, MESSAGE_LANE_ROOT);
const data = leaves.map((l) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address"], [l.address])));

// 2. Fold them (the oracle does this on-chain; here it is local).
const nodes = new Map();
for (let i = 0; i < data.length; i++) {
  const pos = getLeafIndex(BigInt(i + 1));
  nodes.set(pos, hashLeaf(pos, data[i]));
}
const W = BigInt(data.length);
for (let j = 1n; j <= getSize(W); j++) {
  if (heightAt(j) === 1) continue;
  const [l, r] = getChildren(j);
  if (nodes.has(l) && nodes.has(r)) nodes.set(j, hashBranch(j, nodes.get(l), nodes.get(r)));
}
const peaks = getPeakIndexes(W).map((p) => nodes.get(p));
const root = peakBagging(W, peaks);

// 3. The lean record.
const lean = makeLeanArtifact({ lane: MESSAGE_LANE_ROOT, stemXpub: xpubForLane(MNEMONIC), width: Number(W), peaks, root });

// 4. Sign a message at the window now open.
const birthHeight = 1000;
const height = birthHeight + 2 * VALIDITY_WINDOW_BLOCKS + 1;
const window = windowOfJS(height, birthHeight, VALIDITY_WINDOW_BLOCKS);   // 2n
const digest = serialDigestJS(height, ethers.keccak256(ethers.toUtf8Bytes("hello")));

// The device signs the digest with the window's key (software stand-in).
const rw = HDNodeWallet.fromSeed(Mnemonic.fromPhrase(MNEMONIC).computeSeed());
const k = new ethers.SigningKey(rw.derivePath(`${MESSAGE_LANE_ROOT}${window}`).privateKey);
const sig = k.sign(digest).serialized;

// 5. The verifier's check: recover(digest) == the window's leaf address.
ethers.recoverAddress(digest, sig) === leanLeafAddress(lean, Number(window));   // true
```

## Licence

CC0 1.0 for this repository's additions (`LICENSE`); the `mmr-js` dialect
surface it re-exports stays under that project's MIT/CC0 terms (`LICENSE-MMR`
carries the MIT text it inherits from
[wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr)). See the
Credits section above for the honest division of labour.
