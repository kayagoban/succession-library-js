# succession-library-js

JavaScript implementation of the Succession message-signing protocol.

A wallet derives a long list of one-time keys from a single extended key,
folds their addresses into a Merkle Mountain Range and commits the root
on-chain. Each address is used for one window of blocks and then retired, so
a key that leaks is worthless once its window has passed. To sign a message
the wallet proves that the current window's key is in the tree and signs a
height-bound digest with it; a verifier checks the inclusion proof against the
committed root and recovers the signer from the digest. The signer never
handles the whole list of keys.

The library contains the derivation of the key list, the fold (sequentially,
or spread over worker threads), the compact artifact that stores a schedule,
and the signing pipeline that produces the blob a verifier checks.

`npm test` runs 66 tests in 9 files: derivation, folding, the artifact format,
the signing pipeline, the parallel proof against the serial one, and the
digest and window arithmetic against the contract's own values.

## Install and test

```bash
npm install    # depends on ethers (^6) and mmr-js, the MMR implementation
npm test       # 66 tests
```

Install it directly from GitHub:

```bash
npm install github:kayagoban/succession-library-js
```

```js
import { mineFromXpub, makeLeanArtifact, serialSignPersonal } from "succession-library-js";
```

## Credits and provenance

The Merkle Mountain Range construction is
[wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr) (MIT,
© 2019 Wanseob Lim), in the JavaScript port published as
[mmr-js](https://github.com/kayagoban/mmr-js). This library depends on that
package and re-exports its functions; it does not copy them.

The Succession protocol itself — the key list, the schedule fold, the
compact artifact, the height-bound signature — is specified by the contracts
this library is verified against (SerialSigner.sol and the
SerialRootBuilder's `computeRoot`), and by the tests in `test/`.

Licences: the code added here is in the public domain (CC0, `LICENSE`); the
`mmr-js` functions it re-exports remain under that port's MIT licence
(`LICENSE-MMR`). `package.json` declares `(MIT OR CC0-1.0)`.

## How the protocol works

1. **The key list.** Message keys are derived at `m/44'/60'/23571113'/0/<i>`.
   The path is hardened up to the account, and leaf *i* is a non-hardened
   child, so an xpub taken at the stem derives every leaf without the secret.
   `MESSAGE_LANE_ROOT` is this path. The code calls this list of keys a
   "lane".
2. **The schedule.** Leaves 0…width-1 form one Merkle Mountain Range: leaf
   *i*'s data is `keccak256(abi.encode(address_i))`, folded as `mmr-js`
   folds it. The root is `peakBagging(width, peaks)`.
3. **The window.** Block height *h* belongs to window
   `(h − birthHeight) / validityWindow`, a zero-based index into the key list.
   The key for that window is the leaf at that position.
4. **The signature.** The signer signs `serialDigest(height, message)` —
   `keccak256(abi.encode("SerialSigner", uint64 height, bytes32 message))` —
   with the window's key. The result is a blob of
   `(height, serialKey, signature, leafNode, width, siblings, peaks)`,
   ABI-encoded in that order. The inclusion proof ties `serialKey` to the
   committed root, and `leafNode` is the leaf's 1-based position.
5. **The checks on `height`.** A signing request is refused unless
   `height ≥ birthHeight`, unless `height ≤ block.number + maxHeightAhead`
   (the ceiling policy), and unless the height falls in the window that is
   open now. The contract enforces the same three checks.

Two things must match the Solidity byte for byte: `serialDigest` (including
the `"SerialSigner"` identifier) and `peakBagging`.

## API (62 names)

Each entry gives the function's role and how it is used. The module name in
each heading is the source file the entry lives in.

### Configuration — `src/config.js`

#### `RELEASE_CONFIG`
The deployment's parameters, frozen in one object: `BLOCK_SECONDS` (12),
`VALIDITY_WINDOW_BLOCKS` (4), `MAX_HEIGHT_AHEAD_BLOCKS` (50400) and
`STIPEND_WEI` (0.03 ETH). The library names no chain — the caller brings the
provider and the chain id.

#### `MESSAGE_LANE_ROOT`
`"m/44'/60'/23571113'/0/"` — the derivation path prefix of the message keys,
and the root of every leaf in the schedule.

#### `VALIDITY_WINDOW_BLOCKS`, `MAX_HEIGHT_AHEAD_BLOCKS`, `STIPEND_WEI`
The individual values from `RELEASE_CONFIG`, under the names callers use, and
the values a Sepolia deployment inscribes:

- `VALIDITY_WINDOW_BLOCKS` (4) — the length of one signature window in blocks.
  It is the divisor in `window = (height − birthHeight) / validityWindow`, so
  the sign functions take it as a required argument (`validityWindow`); the
  deployed wallet is the authority (`SerialSigner.validityWindow`).
- `MAX_HEIGHT_AHEAD_BLOCKS` (50400) — the ceiling the deployment starts with:
  `isValidSerialSignature` rejects a height above `block.number +
  maxHeightAhead`. Passed to `createWallet`; read from the wallet at verify
  time.
- `STIPEND_WEI` (0.03 ETH) — the amount paid to each successor when the
  signer seat turns over. Passed to `createWallet` as `stipend`.

#### `DEFAULT_CHUNK`
`6` — the default `chunkSize` for the fold. One append costs about 3.4M gas
and six keys about 20M, so this fits in a transaction nearly everywhere.

### Lanes — derivation, `src/lanes.js`

#### `deriveScheduleAddresses(device, count, laneRoot?)`
Derives the first `count` addresses of the key list through a device adapter
(`device.getAddress(path)`, returning an address). Returns an array of
`{path, address}`. This is the hardware path: the adapter is passed in, and
the library never uses WebUSB itself.

#### `deriveScheduleAddressesFromMnemonic(mnemonic, count, laneRoot?)`
The same list, derived from a mnemonic with ethers' HD derivation. Used by
scripts and tests; production derives through the device.

#### `deriveScheduleAddressesStream(mnemonic, count, opts?)`
An async generator that yields one `{path, address}` at a time and returns to
the event loop every `yieldEvery` addresses (default 250). It lets the fold
start at leaf 0 instead of waiting for the whole list to be derived.

#### `deriveScheduleAddressesChunked(mnemonic, count, opts?)`
The stream collected into an array.

#### `xpubForLane(mnemonic, laneRoot?)`
The extended public key at the lane's stem: the key at the last hardened
segment of the path. An xpub cannot derive hardened children, so the stem is
where the export stops. Account 0 and the leaf index are non-hardened and can
be derived from it.

#### `verifyParentNode(node, deviceAdapter, leafCount?, log?)`
Checks a derivation against the device before a full schedule is mined:
derives the first `leafCount` leaves (default 3) from the node and compares
each with the device adapter's `getAddress`. Throws on the first mismatch
("refusing to mine a schedule from this parent") and returns `true` if they
all agree.

#### `encodeXpub(publicKeyHex, chainCodeHex, sha256, SigningKey)` / `makeFastNode(...)`
The xpub encoder and the node wrapper used by `xpubForLane`. Exported for
callers that build the xpub themselves from a device-derived public key and
chain code.

### Mining a schedule — `src/mine.js`

#### `mineFromXpub(provider, computeRootAddress, xpub, opts?)`
Mines a schedule from an xpub: pass the xpub, get the artifact. The addresses
are derived and streamed through the on-chain `computeRoot` oracle in chunks
of `chunkSize`, folding as they are derived. The oracle is a SerialRootBuilder
or the SuccessionRegistry: the contract is the reference implementation, and
no Merkle code runs here. `count` is required. Optional: `onDeviceCheck` (the
provenance check on the first three leaves), `onProgress`, `abortSignal`,
`rpcUrl`, `chunkSize`. Returns the artifact plus `durationMs`.

#### `mineSchedule(provider, computeRootAddress, mnemonic, opts?)`
The same fold, with the addresses derived from a mnemonic. `count` is
required; the options are the same as `mineFromXpub`.

#### `buildScheduleArtifact(provider, computeRootAddress, derivedAddresses, opts?)`
The fold on its own: takes addresses that have already been derived (an array
or a stream) and calls the oracle chunk by chunk. Returns
`{ version, lane, birthHeight, root, width, peaks, addresses, paths, … }`.

#### `graftArtifact(provider, computeRootAddress, currentArtifact, newAddresses, opts?)`
Builds the artifact for a graft: folds a new batch onto an existing artifact
without committing anything, and records the root before and after. The batch
is limited to one transaction's worth. If `walletAddress` is given, the
artifact's root is first checked against the wallet's live `serialRoot()`, and
a mismatch throws.

### The lean artifact — `src/artifact.js`

A schedule is stored as its derivation rather than as its list of addresses:
one xpub, the width, the peaks and the root. That is about 1 KB for any width,
against about 138 MB for a year's list of addresses, which would not fit in
browser storage.

#### `makeLeanArtifact({ lane?, stemXpub, width, peaks, root, subSummits? })`
Builds the lean record `{version, kind: "lean", lane, stemXpub, width, peaks,
root, birthHeight}` from a mine's output. It checks the xpub string, that the
width is positive, that `peaks.length === numOfPeaks(width)`, and that a root
is present. `subSummits` (the mine's per-part summits) is optional and is
stored in the record.

#### `leanLeafAddress(lean, i)`
Returns address *i* of the schedule, derived from `stemXpub` in about 0.84 ms
instead of read from a list. It is the only derivation the signing path needs
for window *i*.

#### `leanLeafDataAt(lean)`
Returns a function `leafAt(i)` that computes a leaf's data on demand. This is
the form of leaf source that `partialMountain` accepts when there is no
array. Each call is one child-key derivation and one hash.

#### `anchorArtifact(provider, walletAddress, lean)`
Checks the artifact against the chain: `peakBagging(lean.width, lean.peaks)`
must equal the wallet's live `serialRoot()`. This is one `eth_call` and a few
local hashes; call it before doing any proof work at signing time. If the two
roots differ it throws, reporting both.

#### `parseArtifact(text)` / `serializeArtifact(artifact)`
Converts an artifact to JSON and back, with validation on the way in. A lean
record without `stemXpub` is rejected by `parseArtifact`.

### The serial signature — `src/sign.js`

#### `serialSignPersonal(pc, cfg, log, DEVICE, artifact, birthHeight, validityWindow, buildProof?)`
Signs a personal-sign message. `pc = { messageHex, height }`, where
`messageHex` is the message bytes in hex without `0x`; it is hashed once with
`keccak256`. The function runs the full sequence: anchor the artifact to the
chain, check the ceiling, derive the window, derive its key, build the proof,
compute the digest, sign. Returns `{blob, encoded}`.

`cfg` is `{ RPC, CHAIN_ID, WALLET, MNEMONIC, provider? }`. The optional
`provider` exists so tests can substitute their own provider.
`DEVICE.signSerialDigest(path, digest)` returns the serialized signature;
that is the one call the hardware or software signer has to implement.

#### `serialSignTypedData(pc, cfg, log, DEVICE, artifact, birthHeight, validityWindow, buildProof?)`
The EIP-712 version. `pc = { typedData: {types, primaryType, domain,
message}, height }`. The function computes `TypedDataEncoder.hash(...)` and
passes the resulting bytes32 into the same pipeline. Everything after the
digest is identical to `serialSignPersonal`.

#### `serialProof(artifact, ordinal, {log}?)`
The default proof builder: `partialMountain` over the artifact's tree at
`ordinal` (1-based). A lean artifact provides the on-demand leaf function; an
older artifact type that stores the addresses maps its list up front. Returns
`{leafPosition, summitPosition, summitHash, siblings}`.

#### `makeProofBuilder(pool)`
Turns a pool that produces proofs in parallel into a `buildProof` function for
`serialSignPersonal` or `serialSignTypedData`. The pool takes one of two
forms: `{proof: fn}`, a function that returns a proof (for example a call to
another context or a test closure), or `{spawn, workerUrl, …}`, which runs
`parallelProof` directly. The result is a function
`(artifact, ordinal, {emit, log}) → proof`, returning the same value as
`serialProof`, bit for bit.

#### `serialDigestJS(height, message)`
The digest a message key signs: `keccak256(abi.encode("SerialSigner", uint64
height, bytes32 message))`. It must be byte-identical to the contract's
`serialDigest`, so that the signature verifies on-chain.

#### `windowOfJS(height, birthHeight, validityWindow)`
The window that a height falls in: `(height − birthHeight) / validityWindow`,
as BigInt division. It truncates negative values toward zero, so the caller
must check the lower bound itself.

#### `ceilingCheck(provider, wallet, height)`
Reads the live policy: `{ ok, height, current, maxAhead }` from
`block.number` and the wallet's `maxHeightAhead()`. `ok` is
`height ≤ current + maxAhead`. Whether to display a refusal is up to the
caller.

#### `CEILING_REFUSAL`
The policy message, as a string.

### Proofs — the fold engine, `src/fold-coordinator.js` + `src/fold-range.js`

#### `foldCoordinator(opts)`
Folds a whole schedule in parallel. It starts a capped pool of workers, gives
each one a leaf range from the width's decomposition, collects the summits by
id, and merges them with `mergeState`.

`opts = { spawn, workerUrl, xpub, width, subSize?, cap?, partLeaves?,
onSummit? }`. `spawn(workerUrl)` must return a handle with the browser
`Worker` interface, `{postMessage, onmessage, onerror, terminate}`. The
caller supplies the spawner: `nodeWorkerSpawner` for Node, or a wrapper around
`new Worker(url)` in a browser.

Returns `{root, width, peaks, subSummits}`, the same values the oracle
produces. Workers derive their own leaves, and only 32-byte summits are
passed between workers.

### Making the parallel genesis fast

The fold is almost entirely leaf derivation: a 2,048-leaf part spends ~89% of
its time in `deriveChild`, ~8% in the leaf hash and ~2% in the fold. So the
tree shape is not where the speed is; the worker pool is. Three things
dominated the measured wall-clock at 2²¹ leaves (2,097,152) in the browser:

- **Keep the workers, do not respawn them per part.** Spawning a worker per
  part costs the bundle load and module init every time — 1,024 spawns at 2²¹.
  `foldCoordinator` spawns `cap` workers once, feeds them parts until the
  queue is dry, and terminates them in a `finally`.
- **Yield between parts.** The worker's `foldRange` is one synchronous
  `buildPart` over the whole part: it does not return to its own message
  loop until it is done, so a coordinator loop that only `await`s the answer
  message never lets a worker drain its queue. The pool then runs its
  workers close to one at a time. One `await new Promise(r => setTimeout(r, 0))`
  after each completed part fixes it: measured over 64 parts at cap 16,
  **387 ms per part without the yield, 119 ms with it** (5.3k → 17.3k
  leaves/s). The coordinator now yields this way in both `foldCoordinator`
  and `foldCoordinatorSMP`.
- **Set `cap` to the machine.** The default is 8. On a 16-thread laptop, 16
  workers was ~2× faster than 8 (2²¹: ~175 s at cap 16 in the plugin, ~236 s
  for the earlier capped build). Pass `cap: navigator.hardwareConcurrency`
  in a browser, or `os.cpus().length` in Node. The old MMR build shipped a
  cap of 8 for renderer-memory safety (16 concurrent workers ≈ 1.9 GB); with
  the vanilla library a part is a flat list of leaf hashes, so the per-worker
  footprint is smaller and the cap is a throughput choice, not a memory wall.

Measured on one 8-core/16-thread laptop at 2²¹ leaves in the browser, 1,024
parts of 2,048: spawn-per-part with cap 8, ~390 s; held pool cap 16, ~175 s
(with the yield); a plain `foldHashes` of the part roots after. The part
size itself barely matters — 512 to 4,096 leaves all tie once the pool is
saturated; pick the smallest that keeps every worker busy to the last ~5%
of the run so the tail is short.

#### `nodeWorkerSpawner(url)`
The Node version of the spawner, for `foldCoordinator` and `parallelProof`:
it wraps a `worker_threads` Worker in the same handle interface. It is only
for Node use; in the browser, pass your own spawner.

#### `foldRange({ xpub, startIdx, endIdx, subSize?, targetOrdinal?, onProgress? })`
Folds one part of the schedule, the leaf range `[startIdx, endIdx)`. It
derives the leaves locally and folds them in sub-chunks of `subSize` (default
1024), merging as it goes. Returns `{root, width, peaks, summitHash}`, plus
`localPath` when `targetOrdinal` is given. It does no RPC, no storage and no
timers, so it runs unchanged inside a worker.

#### `parallelProof(opts)`
Produces the same proof as `partialMountain`, but in parallel: same inputs
(`xpub, width, ordinal, peaks`), same output shape. It splits the mountain
that contains the ordinal into aligned sub-mountains, folds each one in a
worker, stitches the siblings and verifies that the climb ends at the stored
peak.

`opts = { spawn, workerUrl, xpub, width, ordinal, peaks, subSize?,
subsPerMountain?, cap?, subSummits?, fineSplit?, onProgress?, onStage? }`. If
the artifact carries `subSummits`, they are used instead of re-folding those
sub-mountains.

#### `stitchSiblings({ localPath, subSummitPos, subs, summitPos, baseLeaf? })`
Builds the full sibling array from the target sub-mountain's local path, the
sub-summits and the mountain's summit. The result is in the contract's order:
`siblings[i]` is the sibling at height `i+1`, going up.

#### `verifyStitched({ leafOrdinal, leafDataHash, siblings, peak })`
The check that closes the parallel path: it climbs the leaf up the stitched
siblings and requires the result to equal the stored peak. A wrong stored
sub-summit or peak makes this throw.

#### `clampFineSplit(want, span)`
Clamps a requested worker count to what the entry's size allows: a power of
two that divides the span, leaving at least two leaves per worker.

### Helpers — `src/helpers.js`

#### `underfundCheck(provider, wallet, spentWei?)`
Checks whether the wallet has enough to pay what it owes. It reads the
wallet's `stipend()` and `signer()`, estimates the signer's gas, and returns
`{balance, stipend, gasHeadroom, after, needed, underfunded, crown}`. *(The
`crown` field name is legacy vocabulary, kept because the plugin consumes it;
rename is an API change awaiting ruling.)* It
returns the numbers only; displaying them is the caller's job. All values are
read from the chain, and the function selects are computed from the
signatures, never written out.

#### `estimateGasLimit(provider, txish, log, fallback?)`
Estimates a gas limit with 30% added, and returns `fallback` if the estimate
fails.

### The MMR functions — re-exported from `mmr-js`

The schedule is a Merkle Mountain Range, and the functions below are
`mmr-js`'s, re-exported here so that one import gives you both. They are
documented in full in the `mmr-js` README.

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
root on-chain. The fold calls the contract's own `computeRoot`: pass a
provider and the oracle's address (a `SerialRootBuilder`), and the library
handles the chunking.

```js
import { JsonRpcProvider } from "ethers";
import { mineFromXpub, xpubForLane, MESSAGE_LANE_ROOT } from "succession-library-js";

const provider = new JsonRpcProvider("https://rpc.sepolia.org");
const xpub = xpubForLane(mnemonic);                       // the xpub at the lane's stem

const artifact = await mineFromXpub(provider, ORACLE_ADDRESS, xpub, {
  count: 8,                                               // you decide how many keys
  onProgress: ({ phase, done, total }) => console.log(phase, done, total),
});
console.log(artifact.root, artifact.width, artifact.peaks);
```

`mineSchedule` does the same when you have the mnemonic rather than the xpub.
The `root` and `width` it returns are what the deployment records on-chain
(`initialize` / `serialRoot`); `birthHeight` is the block of the deployment.

## Storing the artifact for later signing

Store the **lean artifact**, which holds the derivation rather than the list
of addresses. It is about 1 KB for any width, so its JSON is what you keep.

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

The record holds `lane`, `stemXpub`, `width`, `peaks`, `root` and
`birthHeight`. No addresses are stored: `leanLeafAddress(lean, w)` derives one
in about 0.84 ms when it is needed.

## Signing a message — the serial path

```js
import { serialSignPersonal, serialDigestJS, VALIDITY_WINDOW_BLOCKS } from "succession-library-js";

const height = birthHeight + 2 * VALIDITY_WINDOW_BLOCKS + 1;   // window 2 is open
const pc = { messageHex: "68656c6c6f", height };               // "hello", hex bytes, no 0x

const cfg = { RPC, CHAIN_ID, WALLET, MNEMONIC };             // the wallet and its mnemonic
const DEVICE = {                                              // the signing device
  getAddress: async (path) => ...,
  signSerialDigest: async (path, digest) => ...,              // signs the digest
};

const { blob, encoded } = await serialSignPersonal(
  pc, cfg, console.log, DEVICE, lean, birthHeight, VALIDITY_WINDOW_BLOCKS);

// blob = { height, serialKey, signature, leafNode, width, siblings, peaks }
// encoded = the ABI encoding of that struct, in the contract's order
```

`serialSignPersonal` performs every check before it asks the device to sign:
it checks the artifact against the chain's root, checks the ceiling, derives
the window and its key, builds the proof and computes the digest. The device
is called only if all of them pass. The EIP-712 version is the same call:

```js
const { encoded } = await serialSignTypedData(
  { typedData: { types, primaryType, domain, message }, height },
  cfg, console.log, DEVICE, lean, birthHeight, VALIDITY_WINDOW_BLOCKS);
```

The last argument, `buildProof`, is where a different source of proofs can be
supplied; the next section uses it.

## Signing with workers — the parallel proof

On a large schedule, the default proof builder re-folds the whole mountain
that contains the target leaf, which is expensive at 2^21 leaves.
`parallelProof` does the same work in sub-mountains spread over worker
threads, and the artifact's stored `subSummits` let it answer most of them
from storage instead of folding them. The proof is the same as the serial
one, bit for bit, and so is the resulting blob.

A worker gets one message, `{xpub, startIdx, endIdx, subSize, targetOrdinal}`,
and answers with `foldRange`'s result, `{ok, summitHash, localPath?}`:

```js
// chunk-worker.js (browser Worker) or chunk-worker.cjs (Node worker_threads)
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

With such a worker, pass a proof builder to the same sign call; nothing else
changes:

```js
import { nodeWorkerSpawner, makeProofBuilder, serialSignPersonal } from "succession-library-js";

const spawn = nodeWorkerSpawner(workerPath);                      // Node
// In a browser: spawn = async () => a Worker wrapping chunkWorkerUrl as
// {postMessage, onmessage, onerror, terminate}

const buildProof = makeProofBuilder({ spawn, workerUrl: workerPath, subSize: 1024, subsPerMountain: 8 });
const { blob, encoded } = await serialSignPersonal(
  pc, cfg, log, DEVICE, lean, birthHeight, VALIDITY_WINDOW_BLOCKS, buildProof);
```

The parallel path requires a lean artifact, because it needs the stem xpub.
`makeProofBuilder` also accepts a function that returns a proof
(`{proof: fn}`), for use when the workers live in another context.
Use the parallel builder when the serial proof would take longer than a
window.

### The cost of parallelism

The fold is the only part that runs in parallel; merging the parts is serial
and cheap, one `mergeState` per part. Starting a worker has a cost, so the
pool only pays off above a certain width: on the author's machine the serial
mine is used up to a month of leaves (54,000) and the worker pool above it.
The library guarantees only that the parallel result equals the serial one:
same root, same proof.

### Two requirements for the parallel path

1. **Alignment.** Part boundaries must fall on the binary decomposition of
   the total width, so a part is a power-of-two multiple of the leaf count.
   A part that crosses a mountain boundary builds a different structure, and
   the merged root will not equal the sequential one. The coordinator and
   `foldRange` enforce this; callers who supply their own parts must respect
   it.
2. **Proof continuity.** The stitched siblings are the local path within the
   target sub-mountain followed by one neighbouring summit per merge level.
   Above the mountain that contains the ordinal, the other peaks are carried
   in the blob's `peaks` array. `stitchSiblings` builds this array and
   `verifyStitched` checks it.

## A worked example: commit, prove, verify (offline)

The same path without an RPC: fold the addresses into a root, build the lean
record, and recover the signer from the digest.

```js
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  deriveScheduleAddressesFromMnemonic, xpubForLane, MESSAGE_LANE_ROOT,
  makeLeanArtifact, leanLeafAddress, peakBagging,
  getPeakIndexes, hashLeaf, hashBranch, getSize, getLeafIndex, heightAt, getChildren,
  serialDigestJS, windowOfJS, VALIDITY_WINDOW_BLOCKS,
} from "succession-library-js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;

// 1. The leaves: the lane's addresses (the key list), data-hashed.
const leaves = deriveScheduleAddressesFromMnemonic(MNEMONIC, 8, MESSAGE_LANE_ROOT);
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

The code in this repository is released into the public domain under CC0 1.0
(`LICENSE`). The `mmr-js` functions it re-exports remain under that project's
MIT licence (`LICENSE-MMR` reproduces the MIT text that originated in
[wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr)); see
Credits above for the details. `package.json` declares the combination
`(MIT OR CC0-1.0)`.
