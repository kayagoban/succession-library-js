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

`npm test` runs the unit suite in `test/`: the merkle tree and the slice cache
(`merkle_*.test.js`) and the signing path (`vanilla*.test.js`). The test that
needs a localnet sits apart, in `test/integration/` — `npm run test:integration`
runs it (a node on `127.0.0.1:8545` with the registry deployed).

## Contents

- [Install and test](#install-and-test)
- [Credits and provenance](#credits-and-provenance)
- [How the protocol works](#how-the-protocol-works)
- [API](#api-66-names)
  - [Which protocol — SerialSigner or SerialWallet](#which-protocol--serialsigner-or-serialwallet)
  - [Configuration](#configuration--srcconfigjs)
  - [Lanes — derivation](#lanes--derivation-srclanesjs)
  - [Mining a schedule](#mining-a-schedule--srcminejs)
  - [The lean artifact](#the-lean-artifact--srcartifactjs)
  - [The serial signature](#the-serial-signature--srcsignjs)
  - [Proofs — the fold engine](#proofs--the-fold-engine-srcfold-coordinatorjs--srcfold-rangejs)
  - [Making the parallel genesis fast](#making-the-parallel-genesis-fast)
  - [Helpers](#helpers--srchelpersjs)
  - [The merkle tree](#the-merkle-tree--srcmerkletreejs-srcmerkleslicejs-srcmerklefoldjs)
- [Two pipelines: the simple one and the fast one](#two-pipelines-the-simple-one-and-the-fast-one)
  - [The simple pipeline](#the-simple-pipeline)
  - [The fast pipeline](#the-fast-pipeline)
  - [Wiring the worker pool](#wiring-the-worker-pool)
  - [Measured](#measured-same-artifact-same-leaf-node-one-16-thread-host)
  - [Why the fast path is fast](#why-the-fast-path-is-fast)
  - [The cost of parallelism](#the-cost-of-parallelism)
  - [Two requirements for the parallel path](#two-requirements-for-the-parallel-path)
- [For phone app developers: the slice cache](#for-phone-app-developers-the-slice-cache)
  - [What a cached slice is](#what-a-cached-slice-is)
  - [Quick start](#quick-start)
  - [Sizing, in windows](#sizing-in-windows)
  - [Signing with the cache](#signing-with-the-cache--critical-for-phone-clients)
  - [The cache API](#the-cache-api--the-exported-names)
  - [Laws](#laws-the-tests-pin-them-testmerklecachetestjs)
  - [Where it sits beside the fast pipeline](#where-it-sits-beside-the-fast-pipeline)
- [Licence](#licence)

## Install and test

```bash
npm install    # depends on ethers (^6) and @openzeppelin/merkle-tree
npm test       # the unit suite — no network needed
```

The integration test needs a localnet (a node on `127.0.0.1:8545` with the
registry deployed):

```bash
npm run test:integration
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
   `(h − deployHeight) / validityWindow`, a zero-based index into the key list.
   The key for that window is the leaf at that position.
4. **The signature.** The signer signs `serialDigest(height, message)` —
   `keccak256(abi.encode("SerialSigner", uint64 height, bytes32 message))` —
   with the window's key. The result is a blob of
   `(height, serialKey, signature, leafIndex, width, siblings)`, ABI-encoded
   in that order. The inclusion proof ties `serialKey` to the committed
   root, and `leafIndex` is the leaf's 0-based index in the schedule.
5. **The checks on `height`.** A signing request is refused unless
   `height ≥ deployHeight`, unless `height ≤ block.number + maxHeightAhead`
   (the ceiling policy), and unless the height falls in the window that is
   open now. The contract enforces the same three checks.

Two things must match the Solidity byte for byte: `serialDigest` (including
the `"SerialSigner"` identifier) and the leaf and branch hashes.

## API (66 names)

Each entry gives the function's role and how it is used. The module name in
each heading is the source file the entry lives in.

### Which protocol — SerialSigner or SerialWallet

There are two protocols the library serves, each a draft ERC: the
**Block-Clock Signature Schedule** (the message-key half, implemented by
`SerialSigner`) and the **Rotation-Mandated Wallet** (the spending half,
implemented by `SerialWallet`). They are separate on purpose:
**message-signing authority and spending authority are independent**.

SerialSigner is the message half: the schedule (root, width, ceiling) and
the verifier that checks a blob. SerialWallet is the money half: the signer
key that spends, the stipend, the handover. A deployed `SuccessionWallet`
is both, so one address answers to both sets of calls — but the library's
calls divide by which protocol they belong to.

**SerialSigner — the Block-Clock Signature Schedule.** Everything about the
schedule: the key list, its Merkle tree, the windows, and the blob a
verifier checks. These calls read nothing from SerialWallet.

- Derivation: `MESSAGE_LANE_ROOT`, `xpubForLane`, `deriveScheduleAddresses*`,
  `verifyParentNode`, `encodeXpub`, `makeFastNode`.
- Mining and the artifact: `mineFromXpub`, `mineSchedule`, `mineXpubFast`,
  `buildScheduleArtifact`, `makeLeanArtifact`, `makeLeanArtifactFast`,
  `leanLeafAddress`, `leanLeafHashAt`, `parseArtifact`, `serializeArtifact`.
- Signing: `serialSignPersonal*`, `serialSignTypedData*`, `serialDigestJS`,
  `windowOfJS`, `windowStartJS`, `serialProof`, `serialProofFast`,
  `CEILING_REFUSAL`, the proof builders and the fold engine.
- The tree and the slice cache: `merkleLeafHash` (the schedule leaf),
  `merkleNodeHash`, `merkleRoot`, `merkleProofAt`, `merkleVerify`, the
  `merkle_build*`/`merkle_*Slice*` calls, `buildSliceForWindows`,
  `rollSliceForWindows`, `sliceCoversWindow`.

**SerialWallet — the Rotation-Mandated Wallet.** These are the calls that read SerialWallet's
state (`signer()`, `stipend()`) or need the wallet's own root, and the leaf
its `lock` verifies.

- `underfundCheck(provider, wallet, spentWei?)` — reads `stipend()` and
  `signer()` from the wallet and answers whether it can pay the next
  handover.
- `merkleWalletLeafHash(address, index)` — the wallet leaf (the position-bound
  one `SerialWallet.lock` builds); pass it as the `leafHash` argument to
  `merkleRoot` / `merkleProofAt` / `merkleVerify` to build a wallet tree.
- `estimateGasLimit` — a helper, no contract side.
- The wallet's own calls — `transact`, `lock`, `setStipend`, `scrape` — are
  Solidity, not library. The library does not call them; it supplies the
  leaf, the root and the proof that `lock` verifies.

**Both.** Some calls read one view from each half because a deployed wallet
is both contracts at one address:

- `anchorArtifact(provider, walletAddress, lean)` — checks the artifact's
  root against the wallet's live `serialRoot()` (a SerialSigner view).
- `ceilingCheck(provider, wallet, height)` — reads `maxHeightAhead()` (a
  SerialSigner view) and compares it with the block number. The signing
  entries call it as their policy gate.

**The two leaves.** Same fold, different leaf hash: the schedule leaf is the
double keccak of the address; the wallet leaf is the single keccak of the
address with the 4-byte position appended (see the merkle section below).

### Configuration — `src/config.js`

#### `RELEASE_CONFIG`

*[RELEASE_CONFIG](https://github.com/kayagoban/succession-library-js/blob/master/src/config.js)*
The deployment's parameters, frozen in one object: `BLOCK_SECONDS` (12),
`VALIDITY_WINDOW_BLOCKS` (4), `MAX_HEIGHT_AHEAD_BLOCKS` (50400) and
`STIPEND_WEI` (0.03 ETH). The library names no chain — the caller brings the
provider and the chain id.

#### `MESSAGE_LANE_ROOT`

*[MESSAGE_LANE_ROOT](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
`"m/44'/60'/23571113'/0/"` — the derivation path prefix of the message keys,
and the root of every leaf in the schedule.

#### `VALIDITY_WINDOW_BLOCKS`, `MAX_HEIGHT_AHEAD_BLOCKS`, `STIPEND_WEI`

*[VALIDITY_WINDOW_BLOCKS](https://github.com/kayagoban/succession-library-js/blob/master/src/config.js)*  *[MAX_HEIGHT_AHEAD_BLOCKS](https://github.com/kayagoban/succession-library-js/blob/master/src/config.js)*  *[STIPEND_WEI](https://github.com/kayagoban/succession-library-js/blob/master/src/config.js)*
The individual values from `RELEASE_CONFIG`, under the names callers use, and
the values a Sepolia deployment inscribes:

- `VALIDITY_WINDOW_BLOCKS` (4) — the length of one signature window in blocks.
  It is the divisor in `window = (height − deployHeight) / validityWindow`, so
  the sign functions take it as a required argument (`validityWindow`); the
  deployed wallet is the authority (`SerialSigner.validityWindow`).
- `MAX_HEIGHT_AHEAD_BLOCKS` (50400) — the ceiling the deployment starts with:
  `isValidSerialSignature` rejects a height above `block.number +
  maxHeightAhead`. Passed to `createWallet`; read from the wallet at verify
  time.
- `STIPEND_WEI` (0.03 ETH) — the amount paid to each successor when the
  signer seat turns over. Passed to `createWallet` as `stipend`.

#### `DEFAULT_CHUNK`

*[DEFAULT_CHUNK](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
`6` — the default `chunkSize` for the fold. One append costs about 3.4M gas
and six keys about 20M, so this fits in a transaction nearly everywhere.

### Lanes — derivation, `src/lanes.js`

#### `deriveScheduleAddresses(device, count, laneRoot?)`

*[deriveScheduleAddresses](https://github.com/kayagoban/succession-library-js/blob/master/src/lanes.js)*
Derives the first `count` addresses of the key list through a device adapter
(`device.getAddress(path)`, returning an address). Returns an array of
`{path, address}`. This is the hardware path: the adapter is passed in, and
the library never uses WebUSB itself.

#### `deriveScheduleAddressesFromMnemonic(mnemonic, count, laneRoot?)`

*[deriveScheduleAddressesFromMnemonic](https://github.com/kayagoban/succession-library-js/blob/master/src/lanes.js)*
The same list, derived from a mnemonic with ethers' HD derivation. Used by
scripts and tests; production derives through the device.

#### `deriveScheduleAddressesStream(mnemonic, count, opts?)`
An async generator that yields one `{path, address}` at a time and returns to
the event loop every `yieldEvery` addresses (default 250). It lets the fold
start at leaf 0 instead of waiting for the whole list to be derived.

#### `deriveScheduleAddressesChunked(mnemonic, count, opts?)`

*[deriveScheduleAddressesChunked](https://github.com/kayagoban/succession-library-js/blob/master/src/lanes.js)*
The stream collected into an array.

#### `xpubForLane(mnemonic, laneRoot?)`

*[xpubForLane](https://github.com/kayagoban/succession-library-js/blob/master/src/artifact.js)*
The extended public key at the lane's stem: the key at the last hardened
segment of the path. An xpub cannot derive hardened children, so the stem is
where the export stops. Account 0 and the leaf index are non-hardened and can
be derived from it.

#### `verifyParentNode(node, deviceAdapter, leafCount?, log?)`

*[verifyParentNode](https://github.com/kayagoban/succession-library-js/blob/master/src/lanes.js)*
Checks a derivation against the device before a full schedule is mined:
derives the first `leafCount` leaves (default 3) from the node and compares
each with the device adapter's `getAddress`. Throws on the first mismatch
("refusing to mine a schedule from this parent") and returns `true` if they
all agree.

#### `encodeXpub(publicKeyHex, chainCodeHex, sha256, SigningKey)` / `makeFastNode(...)`

*[encodeXpub](https://github.com/kayagoban/succession-library-js/blob/master/src/lanes.js)*  *[makeFastNode](https://github.com/kayagoban/succession-library-js/blob/master/src/lanes.js)*
The xpub encoder and the node wrapper used by `xpubForLane`. Exported for
callers that build the xpub themselves from a device-derived public key and
chain code.

### Mining a schedule — `src/mine.js`

#### `mineFromXpub(provider, computeRootAddress, xpub, opts?)`

*[mineFromXpub](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
Mines a schedule from an xpub: pass the xpub, get the artifact. The addresses
are derived and streamed through the on-chain `computeRoot` oracle in chunks
of `chunkSize`, folding as they are derived. The oracle is a SerialRootBuilder
or the SuccessionRegistry: the contract is the reference implementation, and
no Merkle code runs here. `count` is required. Optional: `onDeviceCheck` (the
provenance check on the first three leaves), `onProgress`, `abortSignal`,
`rpcUrl`, `chunkSize`. Returns the artifact plus `durationMs`.

#### `mineSchedule(provider, computeRootAddress, mnemonic, opts?)`

*[mineSchedule](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
The same fold, with the addresses derived from a mnemonic. `count` is
required; the options are the same as `mineFromXpub`.

**Why two genesis calls?** They differ only in what the caller holds: a
**lane xpub** (the xpub mine — `mineFromXpub`, the one the wallet and the
plugin's hardware/software lane use) or a **mnemonic** (`mineSchedule`, the
classic software path). The library cannot convert a mnemonic to an xpub
without the key, so it exposes both; the productions callers pass an xpub
and never need `mineSchedule`. Treat `mineFromXpub` as the genesis call —
`mineSchedule` is the mnemonic convenience for scripts and tests.

#### `buildScheduleArtifact(provider, computeRootAddress, derivedAddresses, opts?)`

*[buildScheduleArtifact](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
The fold on its own: takes addresses that have already been derived (an array
or a stream) and folds them. Returns `{ version, lane, deployHeight, root,
width, … }`.

#### `mineXpubFast({ xpub, width, partLeaves?, cap?, spawn?, workerUrl?, onSummit?, onProgress? })`

*[mineXpubFast](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
**The fast genesis.** Folds the schedule in a worker pool (`foldCoordinator`
when `spawn` is given, [foldCoordinatorInThread](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js) otherwise) and returns the
lean artifact **with the mine's part roots**: `{ …, root, width, partSize,
partRoots }` — see `makeLeanArtifactFast`. Those part roots are the mine's
answers, at no extra hashing, and they are what makes the proofs fast: the
proof reads the upper path from them and folds only the leaf's own part.
It makes no RPC call; the contract's `computeRoot` is not involved.

The simple path is `mineFromXpub` / `mineSchedule` (the contract oracle,
no part roots); the fast path is `mineXpubFast`.

### The lean artifact — `src/artifact.js`

A schedule is stored as its derivation rather than as its list of addresses:
one xpub, the width and the root. That is about 1 KB for any width, against
about 138 MB for a year's list of addresses, which would not fit in browser
storage.

#### `makeLeanArtifact({ lane?, stemXpub, width, root })`

*[makeLeanArtifact](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
Builds the lean record `{version, kind: "lean", lane, stemXpub, width, root,
deployHeight}` from a mine's output. It checks the xpub string, that the width
is a power of two, and that a root is present.

#### `makeLeanArtifactFast({ lane?, stemXpub, width, root, partSize, partRoots })`

*[makeLeanArtifactFast](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
**The fast-proof artifact.** The same lean record plus the mine's part roots
(`partSize` leaves per part, `partRoots.length === width / partSize`). It
validates them and stamps `partSize` and `partRoots` onto the record.
`mineXpubFast` already returns this shape. The fast proofs
(`serialProofFast`, `parallelProofFast`) need it; the simple proofs work on
either artifact. The record grows by 32 bytes per part (~32 KB at 2²¹, 1,024
parts).

#### `leanLeafAddress(lean, i)`

*[leanLeafAddress](https://github.com/kayagoban/succession-library-js/blob/master/src/artifact.js)*
Returns address *i* of the schedule, derived from `stemXpub` in about 0.84 ms
instead of read from a list. It is the only derivation the signing path needs
for window *i*.

#### `leanLeafHashAt(lean)`

*[leanLeafHashAt](https://github.com/kayagoban/succession-library-js/blob/master/src/artifact.js)*
Returns a function `leafAt(i)` that computes a leaf's hash on demand — the
leaf source `buildSlice` and `buildPart` accept when there is no array. Each
call is one child-key derivation and one leaf hash.

#### `anchorArtifact(provider, walletAddress, lean)`

*[anchorArtifact](https://github.com/kayagoban/succession-library-js/blob/master/src/artifact.js)*
Checks the artifact against the chain: `lean.root` must equal the wallet's
live `serialRoot()`. This is one `eth_call`; call it before doing any proof
work at signing time. If the two roots differ it throws, reporting both.

#### `parseArtifact(text)` / `serializeArtifact(artifact)`

*[parseArtifact](https://github.com/kayagoban/succession-library-js/blob/master/src/artifact.js)*  *[serializeArtifact](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
Converts an artifact to JSON and back, with validation on the way in. A lean
record without `stemXpub` is rejected by `parseArtifact`.

### The serial signature — `src/sign.js`

#### `serialSignPersonal(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, buildProof?)`

*[serialSignPersonal](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
Signs a personal-sign message. `pc = { messageHex, height }`, where
`messageHex` is the message bytes in hex without `0x`; it is hashed once with
`keccak256`. The function runs the full sequence: anchor the artifact to the
chain, check the ceiling, derive the window, derive its key, build the proof,
compute the digest, sign. Returns `{blob, encoded}`.

`cfg` is `{ RPC, CHAIN_ID, WALLET, MNEMONIC, provider? }`. The optional
`provider` exists so tests can substitute their own provider.
`DEVICE.signSerialDigest(path, digest)` returns the serialized signature;
that is the one call the hardware or software signer has to implement.

#### `serialSignTypedData(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, buildProof?)`

*[serialSignTypedData](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
The EIP-712 version. `pc = { typedData: {types, primaryType, domain,
message}, height }`. The function computes `TypedDataEncoder.hash(...)` and
passes the resulting bytes32 into the same pipeline. Everything after the
digest is identical to `serialSignPersonal`.

#### `serialSignPersonalFast(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, buildProof?)`

*[serialSignPersonalFast](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
**The fast signing entry**: the same arguments and the same blob as
`serialSignPersonal`, but the proof defaults to `proofBuilderFast` — the thin
slice when the artifact carries its `partRoots` (the fast-proof artifact from
`mineXpubFast` / `makeLeanArtifactFast`), the whole-tree `serialProof` when it
does not. Pass a buildProof (`makeProofBuilderFast({spawn})`) to run the
proof on a worker pool.

#### `serialSignTypedDataFast(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, buildProof?)`

*[serialSignTypedDataFast](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
The EIP-712 fast entry: same as `serialSignTypedData`, proof defaults to
`proofBuilderFast`.

#### `serialProof(artifact, leafIndex, {log}?)`

*[serialProof](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
The default proof builder: the slice cache's path for the leaf at `leafIndex`
(0-based). A lean artifact provides the on-demand leaf function; an older
artifact type that stores the addresses maps its list up front. Returns
`{leafIndex, siblings}` — a flat bottom-up sibling array, sealed against the
artifact's root.

This is the **simple** proof: it builds the whole slice — every part of the
tree — because a leaf's sibling path spans the whole tree above the part
level (the widen rule). Its cost grows with the width.

#### `serialProofFast(artifact, leafIndex, {log}?)`

*[serialProofFast](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
**The fast proof**: the same answer as `serialProof`, bit for bit, but when
the artifact carries its `partRoots` it builds a thin slice — the upper path
is read from the part roots, and only the leaf's own part is folded. Falls
back to `serialProof` when the artifact has no part roots. Cost is flat with
width: one part (2,048 leaves).

#### `proofBuilderFast(artifact, leafIndex, opts)`

*[proofBuilderFast](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
The chooser used as the default `buildProof` of the fast signing entries:
`serialProofFast` when `artifact.partRoots` is present, `serialProof`
otherwise.

#### `makeProofBuilder(pool)`

*[makeProofBuilder](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
Turns a pool that produces proofs in parallel into a `buildProof` function for
`serialSignPersonal` or `serialSignTypedData`. The pool takes one of two
forms: `{proof: fn}`, a function that returns a proof (for example a call to
another context or a test closure), or `{spawn, workerUrl, …}`, which runs
`parallelProof` directly. The result is a function
`(artifact, ordinal, {emit, log}) → proof`, returning the same value as
`serialProof`, bit for bit.

This is the **simple** proof builder's pool: `parallelProof` builds every
part of the tree (the widen rule).

#### `makeProofBuilderFast(pool)`

*[makeProofBuilderFast](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
**The fast proof builder's pool**: same shape (`() → buildProof`), but it
runs `parallelProofFast` — the artifact's `partRoots` feed the upper path,
and the leaf's own part is folded k ways across workers (`pool.fineSplit`,
clamped by `clampFineSplit(split, partSize)`). Sealed against the artifact's
root. `pool = { spawn, workerUrl?, cap?, fineSplit?, partLeaves? }`. An
artifact without part roots falls back to `parallelProof`.

#### `serialDigestJS(height, message)`

*[serialDigestJS](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
The digest a message key signs: `keccak256(abi.encode("SerialSigner", uint64
height, bytes32 message))`. It must be byte-identical to the contract's
`serialDigest`, so that the signature verifies on-chain.

#### `windowOfJS(height, deployHeight, validityWindow)`

*[windowOfJS](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
The window that a height falls in: `(height − deployHeight) / validityWindow`,
as BigInt division. It truncates negative values toward zero, so the caller
must check the lower bound itself.

#### `ceilingCheck(provider, wallet, height)`

*[ceilingCheck](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
Reads the live policy: `{ ok, height, current, maxAhead }` from
`block.number` and the wallet's `maxHeightAhead()`. `ok` is
`height ≤ current + maxAhead`. Whether to display a refusal is up to the
caller.

#### `CEILING_REFUSAL`

*[CEILING_REFUSAL](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
The policy message, as a string.

### Proofs — the fold engine, `src/fold-coordinator.js` + `src/fold-range.js`

#### `foldCoordinator(opts)`

*[foldCoordinator](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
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
  and [foldCoordinatorSMP](https://github.com/kayagoban/succession-library-js/blob/master/src/index.js).
- **Set `cap` to the machine.** The default is 8. On a 16-thread laptop, 16
  workers was ~2× faster than 8 (2²¹: ~175 s at cap 16 in the plugin, ~236 s
  for the earlier capped build). Pass `cap: navigator.hardwareConcurrency`
  in a browser, or `os.cpus().length` in Node. The earlier build shipped a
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

*[nodeWorkerSpawner](https://github.com/kayagoban/succession-library-js/blob/master/src/index.js)*
The Node version of the spawner, for `foldCoordinator` and `parallelProof`:
it wraps a `worker_threads` Worker in the same handle interface. It is only
for Node use; in the browser, pass your own spawner.

#### `foldRange({ xpub, startIdx, endIdx, subSize?, targetLeafIndex?, onProgress? })`

*[foldRange](https://github.com/kayagoban/succession-library-js/blob/master/src/fold-range.js)*
Folds one part of the schedule, the leaf range `[startIdx, endIdx)` (a
power-of-two block, aligned to its length). It derives the leaves locally and
folds them into the part root. Returns `{startIdx, endIdx, partSize, leafCount,
root}`, plus `localPath` when `targetLeafIndex` is given. It does no RPC, no
storage and no timers, so it runs unchanged inside a worker.

#### `parallelProof(opts)`

*[parallelProof](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
Produces the same proof as `serialProof`, but with the slice's parts built in
parallel: same inputs (`xpub, width, leafIndex`), same output shape
`{leafIndex, siblings}`. It builds the slice's parts in workers (see
`foldCoordinator`), takes the path from the slice, and verifies it against the
stored root.

`opts = { spawn, workerUrl, xpub, width, leafIndex, partLeaves?, cap?,
onProgress?, onStage? }`. The widen rule applies: a leaf's sibling path spans
the whole tree above the part level, so the slice must cover every part.

This is the **simple** parallel proof — it folds every part of the tree.

#### `parallelProofFast(opts)`

*[parallelProofFast](https://github.com/kayagoban/succession-library-js/blob/master/src/mine.js)*
**The fast parallel proof**: same output as `parallelProof`, bit for bit,
but with `opts.partRoots` (the fast-proof artifact's part roots) the upper
path is read, and only the leaf's own part is folded — split k ways across
workers when `spawn` and `fineSplit` are given. With `opts.root` the path is
sealed (`merkle_climb` lands on the stored root). Falls back to
`parallelProof` when no part roots are passed.

`opts = { xpub, width, leafIndex, partLeaves?, partRoots?, root?, fineSplit?,
cap?, spawn?, workerUrl?, onProgress?, onStage? }`.

#### `clampFineSplit(want, partSize)`

*[clampFineSplit](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)*
Clamps a fine-split request to a legal geometry: a power of two dividing
`partSize`, each sub-block at least 2 leaves. `clampFineSplit(8, 2048) === 8`,
`clampFineSplit(3, 2048) === 2`, `clampFineSplit(4, 2) === 1`.

### Helpers — `src/helpers.js`

#### `underfundCheck(provider, wallet, spentWei?)`

*[underfundCheck](https://github.com/kayagoban/succession-library-js/blob/master/src/helpers.js)*
Checks whether the wallet has enough to pay what it owes. It reads the
wallet's `stipend()` and `signer()`, estimates the signer's gas, and returns
`{balance, stipend, gasHeadroom, after, needed, underfunded, crown}`. *(The
`crown` field name is legacy vocabulary, kept because the plugin consumes it;
rename is an API change awaiting ruling.)* It
returns the numbers only; displaying them is the caller's job. All values are
read from the chain, and the function selects are computed from the
signatures, never written out.

#### `estimateGasLimit(provider, txish, log, fallback?)`

*[estimateGasLimit](https://github.com/kayagoban/succession-library-js/blob/master/src/helpers.js)*
Estimates a gas limit with 30% added, and returns `fallback` if the estimate
fails.

### The merkle tree — `src/merkle/tree.js`, `src/merkle/slice.js`, `src/merkle/fold.js`

The schedule is a perfect binary Merkle tree in the OZ dialect: leaf
`keccak256(keccak256(abi.encode(address)))`, branch
`keccak256(concat(sorted(a, b)))`, root the single top hash of the fixed-order
fold. A schedule's width is a power of two.

Tree: `merkleLeafHash(address)`, `merkleWalletLeafHash(address, index)`,
`merkleNodeHash(a, b)`, `merkleRoot(leafAt, width, leafHash?)`,
`merkleProofAt(leafAt, width, leafIndex, leafHash?)`,
`merkleVerify(proof, root, address, leafHash?, index?)`.

The leaf hash is a parameter. The two callers use different leaves and the
same fold:

- the **schedule leaf** is the double keccak of the address (the default —
  every call that predates the wallet keeps working unchanged);
- the **wallet leaf** binds the position: `merkleWalletLeafHash(address, index)`
  is `keccak256(concat(keccak256(abi.encode(address)), uint32(index)))` — a
  single keccak of the address with the 4-byte index appended, the leaf
  `SerialWallet.lock` builds. The index is in the leaf because the node hash
  sorts its pair: without it a proof would only say "somewhere in the tree",
  not "this position". The keys it commits to sit in a family lane,
  `m/44'/60'/235711'/<blockOrigin>'/<index>`, where `<blockOrigin>` is the
  block height the deployer read and `SerialWallet.blockOrigin` holds: two
  wallets from one seed get different family segments, so the same leaf
  index names different keys in each.

Pass `merkleWalletLeafHash` as the `leafHash` argument to get the wallet
tree — the same `merkleRoot`, `merkleProofAt` and `merkleVerify`, with
positions bound.

The schedule tree is unchanged: `merkleRoot((i) => addrOf(i + 1), 4)` is the
same root it was before the leaf became a parameter.

Slice cache: `merkle_buildPart({partIndex, partSize, leafAt, leafStart?})`,
`merkle_buildSlice({from, to, partSize, leafAt, width, root})`,
`merkle_pathInSlice(slice, leafIndex)`,
`merkle_verifySlicePath(slice, leafIndex, root)`,
`merkle_rollSlice(slice, {from, to, leafAt, width, root})`,
`merkle_covers(slice, leafIndex)`.

The fast slice: `merkle_buildThinSlice({…, partRoots, targetLeafIndex})` —
the same slice with roots-only stand-ins for every part but the leaf's, and
`merkle_fineSlice({slice, leafIndex, split, subRoots})` — the leaf's path
when its part is folded in `split` aligned sub-blocks.

Fold: `merkle_foldHashes(hashes)`, `merkle_foldPartRoots(partRoots)`,
`merkle_partSizeFor(width, want?)`, `merkle_partRanges(width, partSize)`.
`foldPartInThread({xpub, partIndex, partSize})` folds one part in-thread and
returns its root.

## Two pipelines: the simple one and the fast one

**Runnable examples live in [`examples/`](examples/):** `simple-pipeline.mjs`
(genesis through the oracle, `serialSignPersonal`), `fast-pipeline.mjs` (the
worker-pool genesis, the pooled fast proof, `serialSignPersonalFast`) and the
`chunk-worker.mjs` the fast pipeline's worker pool uses.

Every stage has a simple call and a fast call. They return the same values
(bit for bit — the tests pin it); the fast call does the same work with the
tree **not** re-folded: the artifact carries the mine's part roots, the proof
reads the upper path from them and folds only the leaf's own part.

The convention is the `Fast` suffix: the plain name is the simple call, the
same name + `Fast` is the fast one.

The stages, in one line each:

- **Genesis** — derive the schedule's addresses from the xpub and fold them
  into the Merkle root. The simple path asks the chain's `computeRoot`
  oracle; the fast path folds the parts in a worker pool and keeps each
  part's root (`partRoots`) in the artifact.
- **Artifact** — the lean record: `{ lane, stemXpub, width, root }` plus,
  on the fast path, `partSize` and `partRoots`. ~1 KB simple; ~32 KB fast.
- **Proof** — the siblings for one leaf: the simple path rebuilds the whole
  slice; the fast path reads the upper siblings from `partRoots` and folds
  only the leaf's own part.
- **Proof builder** — wraps a worker pool as a `buildProof` callback so the
  proof runs off the calling thread.
- **Sign** — digest the message, sign it with the window's key, and
  assemble the blob `{ height, serialKey, signature, leafIndex, width,
  siblings }`.
- **Default proof chooser** (`proofBuilderFast`) — the `buildProof` the
  fast sign entries default to: the thin slice when the artifact has
  `partRoots`, `serialProof` otherwise.

| Stage | Simple | Fast |
|---|---|---|
| **Genesis** (xpub → artifact) | `mineFromXpub(provider, oracle, xpub, { count })` — the contract's `computeRoot` eth_call, no part roots | `mineXpubFast({ xpub, width, spawn, cap })` — a worker pool folds the parts; the artifact carries `partSize` + `partRoots` (the mine's answers) |
| **Artifact** | `makeLeanArtifact({ stemXpub, width, root })` — ~1 KB | `makeLeanArtifactFast({ stemXpub, width, root, partSize, partRoots })` — same record + the part roots (~32 KB at 2²¹) |
| **Proof** (in-thread) | `serialProof(artifact, leafIndex)` — builds the whole slice | `serialProofFast(artifact, leafIndex)` — thin slice: reads the part roots, folds one part |
| **Proof** (pool) | `parallelProof({ spawn, xpub, width, leafIndex })` — folds every part in workers | `parallelProofFast({ spawn, xpub, width, leafIndex, partRoots, root, fineSplit })` — folds one part, split k ways |
| **Proof builder** | `makeProofBuilder({ spawn, workerUrl })` | `makeProofBuilderFast({ spawn, workerUrl, fineSplit })` |
| **Sign** (personal) | `serialSignPersonal(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, buildProof?)` | `serialSignPersonalFast(…)` — same args, proof defaults to `proofBuilderFast` |
| **Sign** (typed data) | `serialSignTypedData(…)` | `serialSignTypedDataFast(…)` |
| **Default proof chooser** | — (`serialProof`) | `proofBuilderFast(artifact, leafIndex, opts)` |

### The simple pipeline

```js
import {
  xpubForLane, mineFromXpub, makeLeanArtifact,
  serialSignPersonal, VALIDITY_WINDOW_BLOCKS,
} from "succession-library-js";

const xpub = xpubForLane(mnemonic);

// `provider` is an ethers.js provider for the chain being mined — the simple
// mine only uses it for eth_call (the contract's computeRoot oracle):
//   const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8546");
// ORACLE_ADDRESS is the deployed SerialRootBuilder (or the SuccessionRegistry),
// the contract that folds the leaf hashes.

// 1. Genesis: the contract's computeRoot folds the schedule.
const artifact = await mineFromXpub(provider, ORACLE_ADDRESS, xpub, { count: 1024 });

// 2. The lean record (~1 KB).
const lean = makeLeanArtifact({ stemXpub: xpub, width: artifact.width, root: artifact.root });
lean.deployHeight = DEPLOY_HEIGHT;

// 3. Sign — the default proof builds the whole slice.
const { blob, encoded } = await serialSignPersonal(
  { messageHex, height }, cfg, console.log, DEVICE, lean, DEPLOY_HEIGHT, VALIDITY_WINDOW_BLOCKS);
```

### The fast pipeline

```js
import {
  xpubForLane, nodeWorkerSpawner, mineXpubFast, serialSignPersonalFast, VALIDITY_WINDOW_BLOCKS,
} from "succession-library-js";

const xpub = xpubForLane(mnemonic);
const spawn = nodeWorkerSpawner(workerPath);            // Node; in a browser a Worker wrapper

// 1. Genesis: a worker pool folds the parts; the artifact carries the part roots.
const lean = await mineXpubFast({ xpub, width: 1024, spawn, cap: 8 });
lean.deployHeight = DEPLOY_HEIGHT;

// 2. Sign — the proof reads the part roots and folds only the leaf's part.
const { blob, encoded } = await serialSignPersonalFast(
  { messageHex, height }, cfg, console.log, DEVICE, lean, DEPLOY_HEIGHT, VALIDITY_WINDOW_BLOCKS);
```

To take the proof off the calling thread as well (the pooled fast proof):

```js
import { makeProofBuilderFast } from "succession-library-js";

const buildProof = makeProofBuilderFast({ spawn, cap: 8, fineSplit: 8 });
const { blob, encoded } = await serialSignPersonalFast(
  pc, cfg, console.log, DEVICE, lean, DEPLOY_HEIGHT, VALIDITY_WINDOW_BLOCKS, buildProof);
```

### Wiring the worker pool

The fast proofs and the fast genesis both call a `spawn` function you supply.
`spawn()` returns a **worker handle**: an object with the browser `Worker`
interface — `postMessage, onmessage, onerror, terminate` (or a subset of it:
the library sets `onmessage`/`onerror` and calls `postMessage`, and
`terminate` when it is done with the handle).

In Node, `nodeWorkerSpawner(workerUrl)` is that function:

```js
import { nodeWorkerSpawner } from "succession-library-js";

const spawn = nodeWorkerSpawner(new URL("./chunk-worker.mjs", import.meta.url));
```

In a browser, write it yourself; a `Worker` already has the interface:

```js
const spawn = async () => new Worker(new URL("./chunk-worker.js", import.meta.url), { type: "module" });
```

The worker file speaks one message, `{ id, xpub, partIndex, partSize }`, and
answers `{ id, ok: true, root }` (or `{ id, ok: false, error }`) — one
`foldRange` call, no other state. The same worker serves the genesis
(`mineXpubFast`, parts of `partSize`) and the proof (`parallelProofFast`,
sub-blocks of `partSize / fineSplit`, addressed by `partIndex` in the finer
grid):

```js
// chunk-worker.js (browser Worker) or chunk-worker.mjs (Node worker_threads)
import { parentPort } from "node:worker_threads";
import { foldRange } from "succession-library-js";

parentPort.on("message", async ({ id, xpub, partIndex, partSize }) => {
  const startIdx = partIndex * partSize;
  try {
    const r = await foldRange({ xpub, startIdx, endIdx: startIdx + partSize });
    parentPort.postMessage({ id, ok: true, root: r.root });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e.message });
  }
});
```

Where the `spawn` goes, stage by stage:

| call | pool arguments | what it spawns |
|---|---|---|
| `mineXpubFast({ xpub, width, spawn, cap })` | `spawn`, `cap` | one worker per part in flight (`cap` at once), terminated in a `finally` |
| `serialSignPersonalFast(…, buildProof)` with `buildProof = makeProofBuilderFast(pool)` | `pool = { spawn, cap, fineSplit }` (browser: also `workerUrl` if your `spawn` needs it) | `min(cap, fineSplit)` workers for the leaf's part, one sub-block each, terminated after |
| `parallelProofFast({ …, spawn, cap, fineSplit, workerUrl })` directly | the same fields inline | the same, per call |
| `parallelProofFast({ …, fineSplit, spawn: undefined })` | none | nothing: the sub-blocks fold in-thread (the fallback) |
| `serialSignPersonalFast(…, buildProof)` with `buildProof = makeProofBuilderFast({ spawn, cap, fineSplit })` and an artifact **without** `partRoots` | — | falls back to `parallelProof`: every part of the tree is folded in workers |

Two knobs, and the numbers behind them:

- **`cap`** — how many workers run at once. Default 8; set it to the machine
  (`navigator.hardwareConcurrency` in a browser, `os.cpus().length` in Node).
- **`fineSplit`** — how many sub-blocks the leaf's part is folded as. It is
  clamped by `clampFineSplit(split, partSize)` to a power of two dividing
  `partSize` with at least 2 leaves per sub-block; `cap` is further clamped
  to `split`, so `fineSplit` must be ≥ `cap` to use all the workers. Measured
  at 4,096 leaves: split 8 was the best (0.72 s vs 1.32 s in-thread), split 16
  paid the worker startup back (1.04 s).

**Lifetime.** Today the pool is per call: `parallelProofFast` spawns its
workers when it starts and terminates them when it returns, so each proof
pays the worker startup and the worker's `ethers` import (~50–80 ms each).
That is the remaining cost of the fast proof, not the fold. If you want a
held pool across many proofs, the seam is `spawn`/`parallelProofFast`;
the library does not keep a module-level pool, because the caller owns the
lifetime.

### Measured (same artifact, same leaf; Node, one 16-thread host)

| width | parts | `serialProof` (simple) | `serialProofFast` | `parallelProofFast`, fineSplit 8 |
|---|---|---|---|---|
| 4,096 | 2 | 2.75 s | 1.34 s | 0.72 s |
| 16,384 | 8 | 11.35 s | 1.40 s | — |
| 131,072 | 64 | 85.97 s | 1.34 s | — |
| 2,097,152 | 1,024 | ~23 min | 1.575 s | 1.066 s |

The fast proof is flat with width: only the leaf's own 2,048-leaf part folds.
The simple proof grows with the width because it builds every part.

### Why the fast path is fast

- **The part roots are free.** The mine already computes every part root as
  its answer; `mineXpubFast` keeps them (`partRoots`). The upper path of a
  proof is then array reads over those roots — the tree is not re-folded.
- **Only the leaf's part folds** (2,048 leaves), and with `fineSplit` it is
  split into k sub-blocks folded on k workers, their sub-roots stitched up.
- **The seal stays the authority.** The path is still climbed
  (`merkle_climb`) to the stored root; the part roots are derived data, never
  trusted on their own.

### The cost of parallelism

Building the parts is the only part that runs in parallel. Starting a worker
has a cost, so the pool only pays off above a certain width; a small schedule
is cheaper built in the thread that is signing. The library guarantees only
that the fast result equals the simple one: same root, same proof.

### Two requirements for the parallel path

1. **Alignment.** A part is an aligned power-of-two block of leaves —
   `partSizeFor(width, partLeaves)` gives the part size, and `partRanges`
   gives the boundaries. `buildPart` and `foldRange` enforce the power-of-two
   part and its alignment; a misaligned part builds a different subtree.
2. **The widen rule.** A leaf's sibling path includes blocks above the part
   level, and those blocks can span several parts. So the slice must cover
   every part the path needs, or `pathInSlice` throws. `parallelProof` builds
   the whole slice, which always covers it; `parallelProofFast` reads the
   parts' roots which cover it too.

## For phone app developers: the slice cache

A phone signing a serial message on the fast path still folds **one** part
(2,048 leaves) per proof. The slice cache removes that last fold: cache the
parts the next few hours of windows will land in, and every sign inside
that range needs no derivation and no hashing at all — its sibling path is
Map lookups, its leaf hash is one double-keccak, and the seal is a 21-hash
climb against the artifact's root.

The cache is **derived data, never authority**. The artifact's `root` is
the authority; every path is verified against it ([merkle_verifySlicePath](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)),
and a stale or corrupt cache fails there loudly and never ships a bad path.
Build the cache when you need it, and roll it forward as the windows
advance.

### What a cached slice is

- a **part** is a power-of-two block of leaves (2,048 in the wallet) — a
  perfect subtree. Part *i* covers leaves `[i*partSize, (i+1)*partSize)`.
- a **slice** is a set of full part grids (the working set) plus
  roots-only stand-ins for every *other* part (the artifact's `partRoots`,
  32 bytes each — zero derivation). The stand-ins make the upper path
  resolve without folding.
- a path is only provable for a leaf inside a **live** part (a part whose
  grid was built). Leaves in stand-in parts cannot be proven — the cache
  has their root, not their leaves.

### Quick start

```js
import {
  buildSliceForWindows, rollSliceForWindows, serializeSlice, deserializeSlice,
  sliceCoversWindow, merkle_pathInSlice, merkle_verifySlicePath,
} from "succession-library-js";

// artifact = the mined lean record (needs partSize + partRoots: mineXpubFast)
// Cache the parts the next few hours of windows live in. Windows are 0-based
// and inclusive; window w is leafIndex w (windowOf(height) in the contract).
let slice = buildSliceForWindows({ artifact, fromWindow: 100, toWindow: 120 });

// Persist it — plain JSON, no Maps, no closures.
chrome.storage.local.set({ slice: serializeSlice(slice) });

// On wake, revive and use it:
slice = deserializeSlice(JSON.parse(stored));

// Does the cache cover the window I need to sign in?
if (sliceCoversWindow(slice, windowOf(height))) {
  const p = merkle_pathInSlice(slice, windowOf(height));   // just Map lookups
  merkle_verifySlicePath(slice, windowOf(height), artifact.root); // the seal
  // feed p.leafDataHash + p.siblings to your blob
}

// Roll forward when the windows move past the cached range. Live parts the
// new range still needs are kept BY REFERENCE (no re-derivation); only the
// newly-needed parts fold.
slice = rollSliceForWindows({ slice, artifact, fromWindow: 130, toWindow: 150 });
```

### Sizing, in windows

A part holds `partSize / validityWindow` windows. At 2,048 leaves and
4-block / 48 s windows, one part ≈ 27 hours of signing. So "the next few
hours" almost always fits in **one part** — ~256 KiB as hex JSON — and a
wake-up checks coverage, tops up in the background if needed, and signs at
ECDSA-plus-lookups speed while covered. Express the range in **windows**,
not hours: let `validityWindow` (chain-configurable) decide when a part
runs out.

### Signing with the cache — critical for phone clients

The two entries a phone app should call are the **cached signs**:

| lane | entry |
|---|---|
| personal (text message) | [serialSignPersonalCached](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js) |
| typed data (EIP-712) | [serialSignTypedDataCached](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js) |

They are the fast entries with the proof read out of the slice cache when it
covers the window (the path is array lookups + one climb to the root), and
with the fast proof taking over otherwise — a stale cache never blocks a
sign. Same blob, byte for byte, as `serialSignPersonalFast` /
`serialSignTypedDataFast`.

```js
import { serialSignPersonalCached } from "succession-library-js";

const { blob, encoded } = await serialSignPersonalCached(
  pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow,
  slice);  // the slice from buildSliceForWindows / deserializeSlice
```

The `slice` argument is optional: pass the cache you hold (a live slice or
a deserialized one — [deserializeSlice](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)); omit it and the entry falls back
to the fast proof. `makeCachedProof(slice)` is the same logic as a
`buildProof` if you want to hand it to the generic entries yourself.

**Why this is the phone path:** one `serialSignPersonalFast` sign with no
slice folds the window's part (~2–5 s on a phone) — the slow entry
`serialSignPersonal` folds the whole tree (~15–25 s, measured 14–18 s on
the 1-month bench). The cache pays that one-part fold once and then each
sign is ~40 ms of lookup + ECDSA. On a phone, call the cached entries with
a slice for the current part and roll it as the windows advance.

### The cache API — the exported names

All names below are re-exported from `src/index.js` (the "barrel": the single
file that gathers every export, and the entry point of
`import … from "succession-library-js"`).

| call | what it does |
|---|---|
| [`buildSliceForWindows({ artifact, fromWindow, toWindow })`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/cache.js) | build the cache for a window range; live grids for the range's parts, roots-only stand-ins for the rest |
| [`rollSliceForWindows({ slice, artifact, fromWindow, toWindow, leafAt? })`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/cache.js) | extend or shift the cache — shared live parts kept by reference, only new parts fold |
| [`sliceCoversWindow(slice, windowIndex)`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/cache.js) | `true` when the window's leaf is in a live part (provable) |
| [`serializeSlice(slice)`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/cache.js) | plain-JSON string for storage (chrome.storage / localStorage) |
| [`deserializeSlice(obj)`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/cache.js) | revive a stored slice |
| [`merkle_pathInSlice(slice, leafIndex)`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/slice.js) | the proof: `{ leafIndex, leafDataHash, siblings }` — no derivation, no folding |
| [`merkle_verifySlicePath(slice, leafIndex, root)`](https://github.com/kayagoban/succession-library-js/blob/master/src/merkle/slice.js) | the seal: climb the path, compare to the stored root; throws on mismatch |
| **[`serialSignPersonalCached(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, slice?)`](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)** | **critical for phone clients** — the personal-lane sign that reads the cache (falls back to the fast proof when the window isn't covered) |
| **[`serialSignTypedDataCached(pc, cfg, log, DEVICE, artifact, deployHeight, validityWindow, slice?)`](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js)** | **critical for phone clients** — the EIP-712-lane cached sign |
| [`makeCachedProof(slice)`](https://github.com/kayagoban/succession-library-js/blob/master/src/sign.js) | the cached proof as a `buildProof` (for the generic entries) |

### Laws (the tests pin them: `test/merkle_cache.test.js`)

- **C1–C2 — same answers as no cache.** The cached path is bit-identical to
  `serialProofFast`'s, and every leaf inside the cache proves through it.
- **C3 — the seal.** Every cached path climbs to the artifact's root.
- **C4 — plain JSON.** serialize → parse → deserialize leaves the paths
  unchanged; the whole slice is strings and arrays, no class instances.
- **C5 — rolling keeps shared parts by reference.** A roll re-derives only
  the newly-needed part's leaves (`leafAt` call count grows by exactly one
  part).
- **C6 — guard rails.** Windows outside the schedule throw; a bad range
  throws; a slice without a root refuses to seal.

### Where it sits beside the fast pipeline

The fast proof still works with no cache: it folds the one part the window
lives in (split `fineSplit` ways across workers). The cache is the tier
above — the same idea taken to its end: the artifact's `partRoots` removed
the whole-tree fold; the slice cache removes the last part fold.

## Licence

The code in this repository is released into the public domain under CC0 1.0
(`LICENSE`). The dependency `@openzeppelin/merkle-tree` is MIT; see Credits
above for the details. `package.json` declares the combination
`(MIT OR CC0-1.0)`.
