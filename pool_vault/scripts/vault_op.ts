import * as path from "path";
import { PublicKey } from "@solana/web3.js";

import {
  BuiltNote,
  ClientAssetTree,
  JoinSplitProvingArtifacts,
  poseidonN,
  proveTypedCircuit,
  toBytes32,
} from "./join_split";
import { poseidon1 } from "./sol_pool";

const CIRCUITS_DIR = path.join(__dirname, "..", "circuits");
export const TYPED_ARTIFACT_FILES: JoinSplitProvingArtifacts = {
  wasm: path.join(CIRCUITS_DIR, "joinsplit_typed_js", "joinsplit_typed.wasm"),
  zkey: path.join(CIRCUITS_DIR, "joinsplit_typed_final.zkey"),
};

/// `VAULT_RATE_SCALE` in constants.rs and `rateScale` in the circuit.
export const RATE_SCALE = 1_000_000_000_000n;

/// A note's type: 0 is raw value, anything else is shares in that vault.
export const NOTE_TYPE_VALUE = 0n;

export const FIELD_MODULUS = BigInt(
  "21888242871839275222246405745257275088548364400416034343698204186575808495617"
);

/// A typed note.
export async function buildTypedNote(note: {
  amount: bigint;
  privateKey: bigint;
  blinding: bigint;
  type: bigint;
}): Promise<BuiltNote & { type: bigint }> {
  const pubkey = await poseidon1(note.privateKey);
  return { ...note, pubkey, commitment: await poseidonN(note.amount, pubkey, note.blinding, note.type) };
}

export async function typedNullifier(note: BuiltNote & { type: bigint }, leafIndex: number): Promise<bigint> {
  const index = BigInt(leafIndex);
  const auth = await poseidonN(note.privateKey, note.commitment, index);
  return poseidonN(note.commitment, index, auth);
}

export function allocateRate(totalShares: bigint, deployed: bigint): bigint {
  if (totalShares === 0n || deployed === 0n) return RATE_SCALE;
  return (totalShares * RATE_SCALE) / deployed;
}

export function redeemRate(totalShares: bigint, deployed: bigint, withdrawFeeBps = 0n): bigint {
  if (totalShares === 0n) throw new Error("this vault has no shares outstanding");
  const kept = 10_000n - (withdrawFeeBps < MAX_WITHDRAW_FEE_BPS ? withdrawFeeBps : MAX_WITHDRAW_FEE_BPS);
  return (deployed * kept * RATE_SCALE) / (totalShares * 10_000n);
}

/// `MAX_WITHDRAW_FEE_BPS` in state.rs.
export const MAX_WITHDRAW_FEE_BPS = 100n;

export function vaultConversionRate(
  vault: { totalShares: bigint; deployed: bigint; withdrawFeeBps: bigint },
  direction: "allocate" | "redeem"
): bigint {
  if (direction === "allocate") return allocateRate(vault.totalShares, vault.deployed);
  return vault.totalShares === 0n ? 0n : redeemRate(vault.totalShares, vault.deployed, vault.withdrawFeeBps);
}

export interface VaultOpProofArgs {
  /// The proof's amount digest, as the instruction takes it.
  amountDigest: number[];
  opening: VaultOpOpening;
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  noteCiphertexts: Buffer[];
  proofA: number[];
  proofB: number[];
  proofC: number[];
}

/// The two sums and the salt that open a vault operation's amount digest.
export interface VaultOpOpening {
  sumIn: bigint;
  sumOut: bigint;
  salt: bigint;
}

/// `Poseidon(sumIns, sumOuts, salt)` — the circuit's amount digest.
export function amountDigest(opening: VaultOpOpening): Promise<bigint> {
  return poseidonN(opening.sumIn, opening.sumOut, opening.salt);
}

/// A fresh salt, below the field.
export function randomDigestSalt(): bigint {
  // Web Crypto: the app's worker has no `require`.
  return BigInt("0x" + Buffer.from([0, ...globalThis.crypto.getRandomValues(new Uint8Array(31))]).toString("hex"));
}

/// Proves an allocation or a redemption.
export async function generateVaultOpProof(
  inputs: [{ note: BuiltNote & { type: bigint }; leafIndex: number }, { note: BuiltNote & { type: bigint }; leafIndex: number }],
  outputs: [BuiltNote & { type: bigint }, BuiltNote & { type: bigint }],
  tree: Pick<ClientAssetTree, "root" | "path">,
  options: {
    inType: bigint;
    outType: bigint;
    rate: bigint;
    extDataHash: bigint;
    digestSalt?: bigint;
    artifacts?: JoinSplitProvingArtifacts;
  }
): Promise<VaultOpProofArgs> {
  const artifacts = options.artifacts ?? TYPED_ARTIFACT_FILES;
  const sumIn = inputs.reduce((a, i) => a + i.note.amount, 0n);
  const sumOut = outputs.reduce((a, o) => a + o.amount, 0n);
  const expected = (sumIn * options.rate) / RATE_SCALE;
  if (sumOut !== expected) {
    throw new Error(
      `conversion doesn't balance: ${sumIn} in at rate ${options.rate}/${RATE_SCALE} should give ` +
        `${expected}, not ${sumOut}`
    );
  }
  const remainder = sumIn * options.rate - sumOut * RATE_SCALE;
  const opening: VaultOpOpening = { sumIn, sumOut, salt: options.digestSalt ?? randomDigestSalt() };
  const digest = options.inType === options.outType ? 0n : await amountDigest(opening);
  if (options.inType === options.outType) opening.salt = 0n;

  const root = await tree.root();
  const nullifiers = await Promise.all(inputs.map((i) => typedNullifier(i.note, i.leafIndex)));
  const paths = await Promise.all(inputs.map((i) => tree.path(i.leafIndex)));

  const proved = await proveTypedCircuit(
    {
      inType: options.inType,
      outType: options.outType,
      rate: options.rate,
      publicAmount: 0n,
      remainder,
      amountDigest: digest,
      digestSalt: opening.salt,
      extDataHash: options.extDataHash,
    },
    { root, nullifiers, paths, inputs, outputs },
    artifacts
  );
  return { amountDigest: [...toBytes32(digest)], opening, noteCiphertexts: [], ...proved };
}

export function liquidityVaultPda(programId: PublicKey, vaultId: number): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("liquidity_vault"), Buffer.from([vaultId])], programId)[0];
}
export function vaultOpRecordPda(programId: PublicKey, nullifier: number[]): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("vault_op"), Buffer.from(nullifier)], programId)[0];
}

/// `vault_op_ext_data_hash` in shielded_vault_op.rs.
export async function vaultOpExtDataHash(
  vaultId: number,
  relayer: PublicKey,
  payloadHash: Buffer,
  noteCiphertexts: Buffer[]
): Promise<bigint> {
  const { createHash } = await import("crypto");
  const notesHash = createHash("sha256").update(Buffer.concat(noteCiphertexts)).digest();
  const digest = createHash("sha256")
    .update(Buffer.from("vault_op_v1"))
    .update(Buffer.from([vaultId]))
    .update(relayer.toBuffer())
    .update(payloadHash)
    .update(notesHash)
    .digest();
  digest[0] = 0;
  return BigInt("0x" + digest.toString("hex"));
}
