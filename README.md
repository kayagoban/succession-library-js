# succession-library-js

JavaScript implementation of the Succession message-signing protocol.

A wallet derives a long list of one-time keys from a single extended key,
folds their addresses into a Merkle tree and commits the root on-chain. Each
address is used for one window of blocks and then retired, so a key that leaks
is worthless once its window has passed. To sign a message the wallet proves
that the current window's key is in the tree and signs a height-bound digest
with it; a verifier checks the inclusion proof against the committed root and
recovers the signer from the digest. The signer never handles the whole list
of keys.

The library contains the derivation of the key list, the fold (sequentially,
or spread over worker threads), the compact artifact that stores a schedule,
and the signing pipeline that produces the blob a verifier checks.

`npm test` runs the vanilla test suite in `test/`: the merkle tree and the
slice cache (`merkle.test.js`) and the signing path (`vanilla.test.js`).

## Install and test

```bash
npm install    # depends on ethers (^6) and @openzeppelin/merkle-tree
npm test
```

Install it directly from GitHub:

```bash
npm install github:kayagoban/succession-library-js
```

```js
import { mineFromXpub, makeLeanArtifact, serialSignPersonal } from "succession-library-js";
```

## Credits and provenance

The Merkle tree is the standard OpenZeppelin construction, in the audited
JavaScript package [@openzeppelin/merkle-tree](https://www.npmjs.com/package/@openzeppelin/merkle-tree)
(MIT). A leaf is `keccak256(keccak256(abi.encode(address)))` and a branch is
`keccak256(concat(sorted(a, b)))` — the OZ standard hashes. Our thin wrapper
pins the one option that matters: leaves are folded in schedule order
(`sortLeaves` is never true).

The Succession protocol itself — the key list, the schedule fold, the
compact artifact, the height-bound signature — is specified by the contracts
this library is verified against (SerialSigner.sol and the
SerialRootBuilder's `computeRoot`), and by the tests in `test/`.

Licences: the code added here is in the public domain (CC0, `LICENSE`); the
dependency `@openzeppelin/merkle-tree` is MIT. `package.json` declares
`(MIT OR CC0-1.0)`.

## How the protocol works

1. **The key list.** Message keys are derived at `m/44'/60'/23571113'/0/<i>`.
   The path is hardened up to the account, and leaf *i* is a non-hardened
   child, so an xpub taken at the stem derives every leaf without the secret.
   `MESSAGE_LANE_ROOT` is this path. The code calls this list of keys a
   "lane".
2. **The schedule.** Leaves 0…width-1 form one perfect binary Merkle tree:
   the leaf hash is `keccak256(keccak256(abi.encode(address_i)))` (the OZ
   standard leaf hash), and each branch is `keccak256(concat(sorted(a, b)))`.
   The width is a power of two, and the root is the single top hash of the
   fixed-order fold.
3. **The window.** Block height *h* belongs to window
   `(h − birthHeight) / validityWindow`, a zero-based index into the key list.
   The key for that window is the leaf at that position.
4. **The signature.** The signer signs `serialDigest(height, message)` —
   `keccak256(abi.encode("SerialSigner", uint64 height, bytes32 message))` —
   with the window's key. The result is a blob of
   `(height, serialKey, signature, leafIndex, width, siblings)`, ABI-encoded
   in that order. The inclusion proof ties `serialKey` to the committed
   root, and `leafIndex` is the leaf's 0-based index in the schedule.
5. **The checks on `height`.** A signing request is refused unless
   `height ≥ birthHeight`, unless `height ≤ block.number + maxHeightAhead`
   (the ceiling policy), and unless the height falls in the window that is
   open now. The contract enforces the same three checks.

Two things must match the Solidity byte for byte: `serialDigest` (including
the `"SerialSigner"` identifier) and the leaf and branch hashes.

## API (55 names)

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
or a stream) and folds them. Returns `{ version, lane, deployHeight, root,
width, … }`.

### The lean artifact — `src/artifact.js`

A schedule is stored as its derivation rather than as its list of addresses:
one xpub, the width and the root. That is about 1 KB for any width, against
about 138 MB for a year's list of addresses, which would not fit in browser
storage.

#### `makeLeanArtifact({ lane?, stemXpub, width, root })`
Builds the lean record `{version, kind: "lean", lane, stemXpub, width, root,
deployHeight}` from a mine's output. It checks the xpub string, that the width
is a power of two, and that a root is present.

#### `leanLeafAddress(lean, i)`
Returns address *i* of the schedule, derived from `stemXpub` in about 0.84 ms
instead of read from a list. It is the only derivation the signing path needs
for window *i*.

#### `leanLeafHashAt(lean)`
Returns a function `leafAt(i)` that computes a leaf's hash on demand — the
leaf source `buildSlice` and `buildPart` accept when there is no array. Each
call is one child-key derivation and one leaf hash.

#### `anchorArtifact(provider, walletAddress, lean)`
Checks the artifact against the chain: `lean.root` must equal the wallet's
live `serialRoot()`. This is one `eth_call`; call it before doing any proof
work at signing time. If the two roots differ it throws, reporting both.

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

#### `serialProof(artifact, leafIndex, {log}?)`
The default proof builder: the slice cache's path for the leaf at `leafIndex`
(0-based). A lean artifact provides the on-demand leaf function; an older
artifact type that stores the addresses maps its list up front. Returns
`{leafIndex, siblings}` — a flat bottom-up sibling array, sealed against the
artifact's root.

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
Folds a whole schedule in parallel. It spawns a capped pool of workers once,
gives each one aligned parts of the width until the queue is dry, and folds
the part roots in fixed order.

`opts = { spawn, workerUrl, xpub, width, partLeaves?, cap?, onSummit? }`.
`spawn(workerUrl)` must return a handle with the browser `Worker` interface,
`{postMessage, onmessage, onerror, terminate}`. The caller supplies the
spawner: `nodeWorkerSpawner` for Node, or a wrapper around `new Worker(url)`
in a browser.

Returns `{root, width, partSize, partRoots}`. Workers derive their own leaves,
and only a 32-byte part root is passed back per part.

`foldCoordinatorSMP(opts)` is the same with a sub-chunk granularity: the
pool holds sub-chunks (`subSize` leaves) instead of parts, so a small pool
stays busy on work that cannot finish sooner than a sub-chunk.
`foldCoordinatorInThread(opts)` is the same fold without workers.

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

#### `foldRange({ xpub, startIdx, endIdx, subSize?, targetLeafIndex?, onProgress? })`
Folds one part of the schedule, the leaf range `[startIdx, endIdx)` (a
power-of-two block, aligned to its length). It derives the leaves locally and
folds them into the part root. Returns `{startIdx, endIdx, partSize, leafCount,
root}`, plus `localPath` when `targetLeafIndex` is given. It does no RPC, no
storage and no timers, so it runs unchanged inside a worker.

#### `parallelProof(opts)`
Produces the same proof as `serialProof`, but with the slice's parts built in
parallel: same inputs (`xpub, width, leafIndex`), same output shape
`{leafIndex, siblings}`. It builds the slice's parts in workers (see
`foldCoordinator`), takes the path from the slice, and verifies it against the
stored root.

`opts = { spawn, workerUrl, xpub, width, leafIndex, partLeaves?, cap?,
onProgress?, onStage? }`. The widen rule applies: a leaf's sibling path spans
the whole tree above the part level, so the slice must cover every part.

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

### The merkle tree — `src/merkle/tree.js`, `src/merkle/slice.js`, `src/merkle/fold.js`

The schedule is a perfect binary Merkle tree in the OZ dialect: leaf
`keccak256(keccak256(abi.encode(address)))`, branch
`keccak256(concat(sorted(a, b)))`, root the single top hash of the fixed-order
fold. A schedule's width is a power of two.

Tree: `merkleLeafHash(address)`, `merkleNodeHash(a, b)`,
`merkleRoot(leafAt, width)`, `merkleProofAt(leafAt, width, leafIndex)`,
`merkleVerify(proof, root, address)`.

Slice cache: `buildPart({partIndex, partSize, leafAt})`,
`buildSlice({from, to, partSize, leafAt, width, root})`,
`pathInSlice(slice, leafIndex)`, `verifySlicePath(slice, leafIndex, root)`,
`rollSlice(slice, {from, to, leafAt, width, root})`, `covers(slice, leafIndex)`.

Fold: `foldHashes(hashes)`, `foldPartRoots(partRoots)`,
`partSizeFor(width, want?)`, `partRanges(width, partSize)`.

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
console.log(artifact.root, artifact.width);
```

`mineSchedule` does the same when you have the mnemonic rather than the xpub.
The `root` and `width` it returns are what the deployment records on-chain
(`initialize` / `serialRoot`); `deployHeight` is the block of the deployment.

## Storing the artifact for later signing

Store the **lean artifact**, which holds the derivation rather than the list
of addresses. It is about 1 KB for any width, so its JSON is what you keep.

```js
import { makeLeanArtifact, serializeArtifact, parseArtifact, xpubForLane } from "succession-library-js";

const lean = makeLeanArtifact({
  lane: MESSAGE_LANE_ROOT,
  stemXpub: xpubForLane(mnemonic),
  width: artifact.width, root: artifact.root,
});
const stored = serializeArtifact(lean);                  // write this JSON
const back = parseArtifact(stored);                      // read it back later
```

The record holds `lane`, `stemXpub`, `width`, `root` and `deployHeight`. No
addresses are stored: `leanLeafAddress(lean, w)` derives one in about 0.84 ms
when it is needed.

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

// blob = { height, serialKey, signature, leafIndex, width, siblings }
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

On a large schedule, the default proof builder builds the whole slice — every
part of the tree — because a leaf's sibling path spans the whole tree above
the part level (the widen rule). `parallelProof` builds those parts in
worker threads instead of in the thread that is signing. The proof is the
same as the serial one, bit for bit, and so is the resulting blob.

A worker gets one message, `{xpub, partIndex, partSize}`, and answers with
`foldRange`'s result root `{ok, root}`:

```js
// chunk-worker.js (browser Worker) or chunk-worker.cjs (Node worker_threads)
const { parentPort } = require("node:worker_threads");
parentPort.on("message", async (msg) => {
  const { foldRange } = await import("succession-library-js");
  try {
    const startIdx = msg.partIndex * msg.partSize;
    const r = await foldRange({ xpub: msg.xpub, startIdx, endIdx: startIdx + msg.partSize });
    parentPort.postMessage({ id: msg.id, ok: true, root: r.root });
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

const buildProof = makeProofBuilder({ spawn, workerUrl: workerPath, cap: 8 });
const { blob, encoded } = await serialSignPersonal(
  pc, cfg, log, DEVICE, lean, birthHeight, VALIDITY_WINDOW_BLOCKS, buildProof);
```

The parallel path requires a lean artifact, because it needs the stem xpub.
`makeProofBuilder` also accepts a function that returns a proof
(`{proof: fn}`), for use when the workers live in another context.
Use the parallel builder when the serial proof would take longer than a
window.

### The cost of parallelism

Building the parts is the only part that runs in parallel: the parts are
folded in workers, then the path is one array walk over the built slice and a
seal against the stored root. Starting a worker has a cost, so the pool only
pays off above a certain width; a small schedule is cheaper built in the
thread that is signing. The library guarantees only that the parallel result
equals the serial one: same root, same proof.

### Two requirements for the parallel path

1. **Alignment.** A part is an aligned power-of-two block of leaves —
   `partSizeFor(width, partLeaves)` gives the part size, and `partRanges`
   gives the boundaries. `buildPart` and `foldRange` enforce the power-of-two
   part and its alignment; a misaligned part builds a different subtree.
2. **The widen rule.** A leaf's sibling path includes blocks above the part
   level, and those blocks can span several parts. So the slice must cover
   every part the path needs, or `pathInSlice` throws. `parallelProof`
   builds the whole slice, which always covers it.

## A worked example: commit, prove, verify (offline)

The same path without an RPC: fold the addresses into a root, build the lean
record, and recover the signer from the digest.

```js
import { Mnemonic, HDNodeWallet, ethers } from "ethers";
import {
  deriveScheduleAddressesFromMnemonic, xpubForLane, MESSAGE_LANE_ROOT,
  makeLeanArtifact, leanLeafAddress, merkleLeafHash, merkleRoot,
  serialDigestJS, windowOfJS, VALIDITY_WINDOW_BLOCKS,
} from "succession-library-js";

const MNEMONIC = Mnemonic.fromEntropy("0x" + "11".repeat(16)).phrase;

// 1. The leaves: the lane's addresses (the key list), leaf-hashed.
const leaves = deriveScheduleAddressesFromMnemonic(MNEMONIC, 8, MESSAGE_LANE_ROOT);
const leafAt = (i) => merkleLeafHash(leaves[i].address);

// 2. Fold them (the oracle does this on-chain; here it is local).
const W = leaves.length;                                   // a power of two
const root = merkleRoot(leafAt, W);

// 3. The lean record.
const lean = makeLeanArtifact({ lane: MESSAGE_LANE_ROOT, stemXpub: xpubForLane(MNEMONIC), width: W, root });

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
(`LICENSE`). The dependency `@openzeppelin/merkle-tree` is MIT; see Credits
above for the details. `package.json` declares the combination
`(MIT OR CC0-1.0)`.
