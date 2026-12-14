import * as path from "path";
import { PublicKey } from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";

import { POOL_TREE_LEVELS, poseidon1, poseidon2 } from "./sol_pool";

const CIRCUITS_DIR = path.join(__dirname, "..", "circuits");
export const JOIN_SPLIT_WASM_PATH = path.join(CIRCUITS_DIR, "joinsplit_typed_js", "joinsplit_typed.wasm");
export const JOIN_SPLIT_ZKEY_PATH = path.join(CIRCUITS_DIR, "joinsplit_typed_final.zkey");

/// Matches `VAULT_RATE_SCALE` in constants.rs and `rateScale` in the circuit.
export const RATE_SCALE = 1_000_000_000_000n;

/// The BN254 scalar field circom works in.
export const FIELD_MODULUS = BigInt(
  "21888242871839275222246405745257275088548364400416034343698204186575808495617"
);

const BN254_BASE_FIELD_MODULUS = BigInt(
  "21888242871839275222246405745257275088696311157297823662689037894645226208583"
);

export const JOIN_SPLIT_INPUTS = 2;
export const JOIN_SPLIT_OUTPUTS = 2;

export function toBytes32(x: bigint): Buffer {
  return Buffer.from(x.toString(16).padStart(64, "0"), "hex");
}

/// A note of hidden value.
export interface JoinSplitNote {
  amount: bigint;
  /// The spending key.
  privateKey: bigint;
  blinding: bigint;
}

export interface BuiltNote extends JoinSplitNote {
  pubkey: bigint;
  commitment: bigint;
  /// 0 for value, a vault id for that vault's shares. Absent means 0.
  type?: bigint;
}

/// A note's type: 0 is raw value, anything else is shares in that vault.
export const NOTE_TYPE_VALUE = 0n;

export async function buildNote(note: JoinSplitNote, type: bigint = NOTE_TYPE_VALUE): Promise<BuiltNote> {
  const pubkey = await poseidon1(note.privateKey);
  return { ...note, pubkey, commitment: await poseidonN(note.amount, pubkey, note.blinding, type) };
}

export async function poseidonN(...xs: bigint[]): Promise<bigint> {
  const { buildPoseidon } = await import("circomlibjs");
  if (!poseidonInstance) poseidonInstance = await buildPoseidon();
  return poseidonInstance.F.toObject(poseidonInstance(xs));
}

async function poseidon3(a: bigint, b: bigint, c: bigint): Promise<bigint> {
  return poseidonN(a, b, c);
}
let poseidonInstance: any = null;

/// An unused input slot: worth zero, proving no membership.
export async function emptyNote(privateKey: bigint, blinding: bigint): Promise<BuiltNote> {
  return buildNote({ amount: 0n, privateKey, blinding });
}

export async function noteNullifier(note: BuiltNote, leafIndex: number): Promise<bigint> {
  const index = BigInt(leafIndex);
  const auth = await poseidon3(note.privateKey, note.commitment, index);
  return poseidon3(note.commitment, index, auth);
}

/// Mirrors `PoolAssetTree` on chain.
export class ClientAssetTree {
  private zeros: bigint[] = [];
  private layers: bigint[][] = [[]];
  private ready: Promise<void>;

  constructor() {
    this.ready = this.init();
  }

  private async init() {
    this.zeros = [0n];
    for (let i = 1; i <= POOL_TREE_LEVELS; i++) {
      this.zeros.push(await poseidon2(this.zeros[i - 1], this.zeros[i - 1]));
    }
  }

  async insert(leaf: bigint): Promise<number> {
    return (await this.insertMany([leaf]))[0];
  }

  /// Appends leaves in order and returns their indices.
  async insertMany(leaves: bigint[]): Promise<number[]> {
    await this.ready;
    const first = this.layers[0].length;
    if (leaves.length === 0) return [];
    this.layers[0].push(...leaves);
    let from = first;
    for (let level = 0; level < POOL_TREE_LEVELS; level++) {
      const cur = this.layers[level];
      const next = (this.layers[level + 1] ??= []);
      // Parents of the changed nodes: from the one over `from` to the last.
      for (let parent = from >> 1; parent * 2 < cur.length; parent++) {
        const left = cur[parent * 2];
        const right = parent * 2 + 1 < cur.length ? cur[parent * 2 + 1] : this.zeros[level];
        next[parent] = await poseidon2(left, right);
      }
      from >>= 1;
    }
    return leaves.map((_, i) => first + i);
  }

  async root(): Promise<bigint> {
    await this.ready;
    const top = this.layers[POOL_TREE_LEVELS];
    return top && top.length > 0 ? top[0] : this.zeros[POOL_TREE_LEVELS];
  }

  async rootBytes32(): Promise<number[]> {
    return [...toBytes32(await this.root())];
  }

  async path(index: number): Promise<bigint[]> {
    await this.ready;
    let idx = index;
    const pathElements: bigint[] = [];
    for (let level = 0; level < POOL_TREE_LEVELS; level++) {
      const cur = this.layers[level] ?? [];
      const siblingIndex = idx % 2 ? idx - 1 : idx + 1;
      pathElements.push(siblingIndex < cur.length ? cur[siblingIndex] : this.zeros[level]);
      idx = Math.floor(idx / 2);
    }
    return pathElements;
  }
}

/// What a proof needs from a tree: its root, and a path per input.
export interface ProvingTree {
  root(): Promise<bigint>;
  path(index: number): Promise<bigint[]>;
}

export class RootOnlyTree implements ProvingTree {
  constructor(private readonly current: bigint) {}

  async root(): Promise<bigint> {
    return this.current;
  }

  async path(_index: number): Promise<bigint[]> {
    return new Array(POOL_TREE_LEVELS).fill(0n);
  }
}

export interface JoinSplitInput {
  note: BuiltNote;
  /// Where the note sits in the tree.
  leafIndex: number;
}

export interface JoinSplitProofArgs {
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  proofA: number[];
  proofB: number[];
  proofC: number[];
}

export interface JoinSplitProvingArtifacts {
  wasm: string | Uint8Array;
  zkey: string | Uint8Array;
}

export const JOIN_SPLIT_ARTIFACT_FILES: JoinSplitProvingArtifacts = {
  wasm: JOIN_SPLIT_WASM_PATH,
  zkey: JOIN_SPLIT_ZKEY_PATH,
};

async function groth16(): Promise<{ fullProve: (i: unknown, w: unknown, z: unknown) => Promise<{ proof: any }> }> {
  const loaded: any = await import("snarkjs");
  return loaded.groth16 ?? loaded.default?.groth16;
}

export function publicAmountField(depositing: bigint, owed: bigint): bigint {
  if (depositing > 0n && owed > 0n) {
    throw new Error("a join-split moves value one way: pass a deposit or an owed amount, not both");
  }
  if (owed > 0n) return FIELD_MODULUS - owed;
  return depositing;
}

export async function generateJoinSplitProof(
  inputs: [JoinSplitInput, JoinSplitInput],
  outputs: [BuiltNote, BuiltNote],
  tree: ProvingTree,
  extDataHash: bigint,
  options: { depositing?: bigint; owed?: bigint; artifacts?: JoinSplitProvingArtifacts } = {}
): Promise<JoinSplitProofArgs> {
  const depositing = options.depositing ?? 0n;
  const owed = options.owed ?? 0n;
  const artifacts = options.artifacts ?? JOIN_SPLIT_ARTIFACT_FILES;

  const sumIn = inputs[0].note.amount + inputs[1].note.amount;
  const sumOut = outputs[0].amount + outputs[1].amount;
  if (sumIn + depositing - owed !== sumOut) {
    throw new Error(
      `join-split does not balance: ${sumIn} in + ${depositing} deposited - ${owed} owed != ${sumOut} out`
    );
  }

  const root = await tree.root();
  const nullifiers = await Promise.all(inputs.map((i) => noteNullifier(i.note, i.leafIndex)));
  const paths = await Promise.all(inputs.map((i) => tree.path(i.leafIndex)));

  return proveTypedCircuit(
    {
      // A deposit or a spend converts nothing: both types are value and the rate is the scale.
      inType: NOTE_TYPE_VALUE,
      outType: NOTE_TYPE_VALUE,
      rate: RATE_SCALE,
      publicAmount: publicAmountField(depositing, owed),
      // Nothing is converted, so nothing is left over; the circuit forces zero.
      remainder: 0n,
      // A same-type operation binds no amounts: the digest must be zero.
      amountDigest: 0n,
      digestSalt: 0n,
      extDataHash,
    },
    { root, nullifiers, paths, inputs, outputs },
    artifacts
  );
}

/// The scalars that differ between a join-split and a vault op.
export interface TypedCircuitScalars {
  inType: bigint;
  outType: bigint;
  rate: bigint;
  publicAmount: bigint;
  remainder: bigint;
  amountDigest: bigint;
  digestSalt: bigint;
  extDataHash: bigint;
}

/// Proves with the typed join-split circuit and encodes the result the way groth16-solana verifies it.
export async function proveTypedCircuit(
  scalars: TypedCircuitScalars,
  witness: {
    root: bigint;
    nullifiers: bigint[];
    paths: bigint[][];
    inputs: readonly JoinSplitInput[];
    outputs: readonly BuiltNote[];
  },
  artifacts: JoinSplitProvingArtifacts
): Promise<JoinSplitProofArgs> {
  const { root, nullifiers, paths, inputs, outputs } = witness;
  const input = {
    root: root.toString(),
    inType: scalars.inType.toString(),
    outType: scalars.outType.toString(),
    rate: scalars.rate.toString(),
    publicAmount: scalars.publicAmount.toString(),
    remainder: scalars.remainder.toString(),
    amountDigest: scalars.amountDigest.toString(),
    digestSalt: scalars.digestSalt.toString(),
    extDataHash: scalars.extDataHash.toString(),
    inputNullifier: nullifiers.map((n) => n.toString()),
    outputCommitment: outputs.map((o) => o.commitment.toString()),
    inAmount: inputs.map((i) => i.note.amount.toString()),
    inPrivateKey: inputs.map((i) => i.note.privateKey.toString()),
    inBlinding: inputs.map((i) => i.note.blinding.toString()),
    inPathIndices: inputs.map((i) => i.leafIndex.toString()),
    inPathElements: paths.map((p) => p.map((x) => x.toString())),
    outAmount: outputs.map((o) => o.amount.toString()),
    outPubkey: outputs.map((o) => o.pubkey.toString()),
    outBlinding: outputs.map((o) => o.blinding.toString()),
  };

  const { proof } = await groth16().then((g) => g.fullProve(input, artifacts.wasm, artifacts.zkey));

  const negatedAy =
    (BN254_BASE_FIELD_MODULUS - (BigInt(proof.pi_a[1]) % BN254_BASE_FIELD_MODULUS)) % BN254_BASE_FIELD_MODULUS;

  return {
    root: [...toBytes32(root)],
    nullifiers: nullifiers.map((n) => [...toBytes32(n)]),
    commitments: outputs.map((o) => [...toBytes32(o.commitment)]),
    proofA: [...toBytes32(BigInt(proof.pi_a[0])), ...toBytes32(negatedAy)],
    proofB: [
      ...toBytes32(BigInt(proof.pi_b[0][1])),
      ...toBytes32(BigInt(proof.pi_b[0][0])),
      ...toBytes32(BigInt(proof.pi_b[1][1])),
      ...toBytes32(BigInt(proof.pi_b[1][0])),
    ],
    proofC: [...toBytes32(BigInt(proof.pi_c[0])), ...toBytes32(BigInt(proof.pi_c[1]))],
  };
}

export function splPoolAssetPda(programId: PublicKey, assetId: number): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("spl_pool_asset"), Buffer.from([assetId])], programId)[0];
}
export function poolAssetTreePda(programId: PublicKey, assetId: number): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("spl_pool_asset_tree"), Buffer.from([assetId])], programId)[0];
}
export function poolAssetVaultPda(programId: PublicKey, assetId: number): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("spl_pool_asset_vault"), Buffer.from([assetId])], programId)[0];
}

export const NULLIFIER_BUCKETS = 4096;
const BUCKET_COUNT_OFFSET = 8 + 2 + 1;
const BUCKET_HEADER_LEN = BUCKET_COUNT_OFFSET + 4;

/// Which bucket holds a nullifier: its low bits (the high bits of a field element are not uniform).
export function nullifierBucketIndex(nullifier: ArrayLike<number>): number {
  return ((nullifier[30] << 8) | nullifier[31]) % NULLIFIER_BUCKETS;
}
export function nullifierBucketPda(programId: PublicKey, nullifier: ArrayLike<number>): PublicKey {
  const index = Buffer.alloc(2);
  index.writeUInt16LE(nullifierBucketIndex(nullifier));
  return PublicKey.findProgramAddressSync([Buffer.from("nullifier_bucket"), index], programId)[0];
}
/// The two bucket accounts an operation names, by its input nullifiers.
export function nullifierBucketAccounts(
  programId: PublicKey,
  nullifiers: ArrayLike<number>[]
): { nullifierBucket0: PublicKey; nullifierBucket1: PublicKey } {
  return {
    nullifierBucket0: nullifierBucketPda(programId, nullifiers[0]),
    nullifierBucket1: nullifierBucketPda(programId, nullifiers[1]),
  };
}
export function bucketHolds(data: Buffer, nullifier: ArrayLike<number>): boolean {
  if (data.length < BUCKET_HEADER_LEN) return false;
  const target = Buffer.from(nullifier as number[]);
  let low = 0;
  let high = Math.min(data.readUInt32LE(BUCKET_COUNT_OFFSET), Math.floor((data.length - BUCKET_HEADER_LEN) / 32));
  while (low < high) {
    const mid = (low + high) >> 1;
    const at = BUCKET_HEADER_LEN + mid * 32;
    const order = data.subarray(at, at + 32).compare(target);
    if (order === 0) return true;
    if (order < 0) low = mid + 1;
    else high = mid;
  }
  return false;
}
/// Anchor's `#[event_cpi]` signer, which every leaf-inserting instruction names.
export function eventAuthorityPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], programId)[0];
}
export function joinSplitOpRecordPda(programId: PublicKey, nullifier: number[]): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("join_split_op"), Buffer.from(nullifier)], programId)[0];
}

export async function joinSplitExtDataHash(
  assetId: number,
  signer: PublicKey,
  fee: bigint,
  payloadHash: Buffer,
  noteCiphertexts: Buffer[],
  /// A deposit's is zeros: it pays no one.
  payoutCommitment: Buffer = Buffer.alloc(32)
): Promise<bigint> {
  const { createHash } = await import("crypto");
  const feeLe = Buffer.alloc(8);
  feeLe.writeBigUInt64LE(fee);
  const notesHash = createHash("sha256").update(Buffer.concat(noteCiphertexts)).digest();
  const digest = createHash("sha256")
    .update(Buffer.from("join_split_v3"))
    .update(Buffer.from([assetId]))
    .update(signer.toBuffer())
    .update(feeLe)
    .update(payloadHash)
    .update(notesHash)
    .update(payoutCommitment)
    .digest();
  digest[0] = 0;
  return BigInt("0x" + digest.toString("hex"));
}

export const bn = (x: bigint) => new BN(x.toString());

import { x25519 } from "@noble/curves/ed25519";
import { chacha20poly1305 } from "@noble/ciphers/chacha";
import { createHash } from "crypto";

export const NOTE_SPEND_KEY_DST = "zcrypt/joinsplit-spend-key/v1";
export const NOTE_VIEW_KEY_DST = "zcrypt/joinsplit-view-key/v1";
export const NOTE_ENCRYPTION_DST = "zcrypt/joinsplit-note/v1";
export const NOTE_BLINDING_DST = "zcrypt/joinsplit-blinding/v1";

export const NOTE_CIPHERTEXT_LEN = 56; // 32 ephemeral + 8 amount + 16 tag

/// Where a note is sent.
export interface NoteAddress {
  notePubkey: bigint;
  viewPubkey: Buffer;
}

export interface NoteViewingKey {
  privateKey: bigint; // the circuit's spending key
  viewPrivate: Buffer; // X25519
  address: NoteAddress;
}

const hash = (dst: string, ...parts: Buffer[]) =>
  createHash("sha256").update(Buffer.from(dst)).update(Buffer.concat(parts)).digest();

/// A field element from a hash, reduced into BN254's scalar field so the circuit accepts it.
function toScalar(bytes: Buffer): bigint {
  return BigInt("0x" + bytes.toString("hex")) % FIELD_MODULUS;
}

export async function deriveNoteAddress(noteSeed: Buffer): Promise<NoteViewingKey> {
  const privateKey = toScalar(hash(NOTE_SPEND_KEY_DST, noteSeed));
  // X25519 private keys are clamped by the library, so any 32 bytes do.
  const viewPrivate = hash(NOTE_VIEW_KEY_DST, noteSeed);
  return {
    privateKey,
    viewPrivate,
    address: {
      notePubkey: await poseidon1(privateKey),
      viewPubkey: Buffer.from(x25519.getPublicKey(viewPrivate)),
    },
  };
}

function noteKeys(shared: Buffer, ephemeralPubkey: Buffer) {
  const material = hash(NOTE_ENCRYPTION_DST, ephemeralPubkey, shared);
  return {
    key: material,
    nonce: hash(NOTE_ENCRYPTION_DST + "/nonce", material).subarray(0, 12),
    blinding: toScalar(hash(NOTE_BLINDING_DST, material)),
  };
}

/// Builds an output note addressed to `to`, and the 56 bytes that travel with it on chain.
export async function encryptNote(
  to: NoteAddress,
  amount: bigint,
  ownPrivateKey?: bigint,
  /// The note's type: value unless it is a vault's shares.
  type: bigint = NOTE_TYPE_VALUE
): Promise<{ note: BuiltNote; ciphertext: Buffer }> {
  const ephemeralPrivate = x25519.utils.randomPrivateKey();
  const ephemeralPubkey = Buffer.from(x25519.getPublicKey(ephemeralPrivate));
  const shared = Buffer.from(x25519.getSharedSecret(ephemeralPrivate, to.viewPubkey));
  const { key, nonce, blinding } = noteKeys(shared, ephemeralPubkey);

  const plaintext = Buffer.alloc(8);
  plaintext.writeBigUInt64LE(amount);
  // noble appends the 16-byte tag, giving exactly 24 bytes here.
  const sealed = Buffer.from(chacha20poly1305(key, nonce).encrypt(plaintext));

  return {
    note: {
      amount,
      privateKey: ownPrivateKey ?? 0n,
      blinding,
      pubkey: to.notePubkey,
      commitment: await poseidonN(amount, to.notePubkey, blinding, type),
      type,
    },
    ciphertext: Buffer.concat([ephemeralPubkey, sealed]),
  };
}

/// Tries to open one output as ours.
export async function tryDecryptNote(
  viewing: NoteViewingKey,
  ciphertext: Buffer,
  commitment: bigint,
  /// The types to try, value first.
  types: bigint[] = [NOTE_TYPE_VALUE]
): Promise<BuiltNote | null> {
  if (ciphertext.length !== NOTE_CIPHERTEXT_LEN) return null;
  try {
    const ephemeralPubkey = ciphertext.subarray(0, 32);
    const shared = Buffer.from(x25519.getSharedSecret(viewing.viewPrivate, ephemeralPubkey));
    const { key, nonce, blinding } = noteKeys(shared, Buffer.from(ephemeralPubkey));
    const plaintext = Buffer.from(chacha20poly1305(key, nonce).decrypt(ciphertext.subarray(32)));
    const amount = plaintext.readBigUInt64LE(0);

    // The tag already says the ciphertext was meant for this viewing key.
    for (const type of types) {
      const candidate = await poseidonN(amount, viewing.address.notePubkey, blinding, type);
      if (candidate === commitment) {
        return { amount, privateKey: viewing.privateKey, blinding, pubkey: viewing.address.notePubkey, commitment, type };
      }
    }
    return null;
  } catch {
    // Not ours: a failed tag is the expected answer for every note but ours.
    return null;
  }
}

/// Every note in `leaves` this wallet can spend, with where each one sits.
export async function scanNotes(
  viewing: NoteViewingKey,
  leaves: { commitment: bigint; leafIndex: number; noteCiphertext: Buffer }[]
): Promise<{ note: BuiltNote; leafIndex: number }[]> {
  const found: { note: BuiltNote; leafIndex: number }[] = [];
  for (const leaf of leaves) {
    const note = await tryDecryptNote(viewing, leaf.noteCiphertext, leaf.commitment);
    if (note) found.push({ note, leafIndex: leaf.leafIndex });
  }
  return found;
}

/// The 56 bytes an unused output slot carries.
export function dummyNoteCiphertext(): Buffer {
  // Web Crypto: the app's worker has no `require`.
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(NOTE_CIPHERTEXT_LEN)));
}

export interface AssetLeafSource {
  assetLeaves(
    assetId: number,
    fromIndex: number
  ): Promise<{ total: number; leaves: { index: number; leaf: string; note: string; nullifier: string }[] }>;
}

export interface SyncedAsset {
  tree: ClientAssetTree;
  leaves: { index: number; commitment: bigint; noteCiphertext: Buffer; nullifier: string }[];
  spent: Set<string>;
}

/// Pulls a whole asset and rebuilds its tree locally.
export async function syncAssetTree(source: AssetLeafSource, assetId: number): Promise<SyncedAsset> {
  const tree = new ClientAssetTree();
  const leaves: SyncedAsset["leaves"] = [];
  const spent = new Set<string>();

  let fromIndex = 0;
  for (;;) {
    const page = await source.assetLeaves(assetId, fromIndex);
    const commitments: bigint[] = [];
    for (const entry of page.leaves) {
      if (entry.index !== leaves.length) {
        throw new Error(`asset ${assetId} is missing leaf ${leaves.length} (got ${entry.index})`);
      }
      const commitment = BigInt(`0x${entry.leaf}`);
      commitments.push(commitment);
      leaves.push({
        index: entry.index,
        commitment,
        noteCiphertext: Buffer.from(entry.note, "hex"),
        nullifier: entry.nullifier,
      });
      spent.add(entry.nullifier);
    }
    // A page at a time: one batch hashes each changed node once.
    await tree.insertMany(commitments);
    fromIndex = leaves.length;
    if (fromIndex >= page.total || page.leaves.length === 0) break;
  }
  return { tree, leaves, spent };
}

export interface OwnedNote {
  note: BuiltNote;
  leafIndex: number;
  spent: boolean;
}

/// Everything in a synced asset this wallet can open, and which of it is already spent.
export async function findOwnNotes(
  viewing: NoteViewingKey,
  synced: SyncedAsset,
  programId: PublicKey,
  /// Note types to look for — value, plus any vault's shares.
  types: bigint[] = [NOTE_TYPE_VALUE]
): Promise<OwnedNote[]> {
  const owned: OwnedNote[] = [];
  for (const leaf of synced.leaves) {
    const note = await tryDecryptNote(viewing, leaf.noteCiphertext, leaf.commitment, types);
    if (!note) continue;
    const nullifier = (await noteNullifier(note, leaf.index)).toString(16).padStart(64, "0");
    owned.push({ note, leafIndex: leaf.index, spent: synced.spent.has(nullifier) });
  }
  return owned;
}

/// What this wallet could actually spend right now.
export async function spendableNotes(
  viewing: NoteViewingKey,
  synced: SyncedAsset,
  programId: PublicKey
): Promise<OwnedNote[]> {
  return (await findOwnNotes(viewing, synced, programId)).filter((n) => !n.spent);
}
