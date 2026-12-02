// Shielding tokens into an ASSET, with an amount the user chooses.

import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import idl from "@repo/target/idl/sol_zcash_bridge.json";
import { eventAuthorityPda, nullifierBucketPda, poolAssetTreePda, poolAssetVaultPda, splPoolAssetPda } from "@repo/scripts/join_split";
import { poolDepositFee } from "@repo/scripts/pool_fees";

/// An asset as the chain has it.
export interface PoolAsset {
  assetId: number;
  mint: PublicKey;
  depositFeeBps?: number;
  withdrawFeeBps?: number;
  /// Where deposit fees go. The default key while no fee is set.
  feeTreasury?: PublicKey;
}

/// What depositing `amount` from a wallet costs and what the note is worth.
export function depositSplit(asset: PoolAsset, amount: bigint): { fee: bigint; value: bigint } {
  const fee = poolDepositFee(amount, asset.depositFeeBps ?? 0);
  return { fee, value: amount - fee };
}

const FEDERATION_SEED = Buffer.from("sol_federation");
const deposit = idl.instructions.find((instruction) => instruction.name === "pool_deposit_asset")!;

export interface AssetDepositProof {
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  noteCiphertexts: string[];
  proofA: number[];
  proofB: number[];
  proofC: number[];
}

const u64 = (value: bigint): Buffer => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
};

export function poolDepositAssetInstruction(options: {
  programId: PublicKey;
  depositor: PublicKey;
  asset: PoolAsset;
  amount: bigint;
  proof: AssetDepositProof;
  payer?: PublicKey;
}): TransactionInstruction {
  const { programId, depositor, asset, amount, proof, payer } = options;
  const { assetId } = asset;
  const { fee } = depositSplit(asset, amount);
  if (fee > 0n && !asset.feeTreasury) throw new Error("this asset charges a deposit fee but its treasury isn't known");

  const byName: Record<string, PublicKey> = {
    depositor,
    federation_config: PublicKey.findProgramAddressSync([FEDERATION_SEED], programId)[0],
    spl_pool_asset: splPoolAssetPda(programId, assetId),
    pool_asset_tree: poolAssetTreePda(programId, assetId),
    mint: asset.mint,
    depositor_token_account: getAssociatedTokenAddressSync(asset.mint, depositor, true),
    pool_token_vault: poolAssetVaultPda(programId, assetId),
    nullifier_bucket_0: nullifierBucketPda(programId, proof.nullifiers[0]),
    nullifier_bucket_1: nullifierBucketPda(programId, proof.nullifiers[1]),
    // An optional account left out is passed as the program's own id.
    fee_treasury: fee > 0n ? asset.feeTreasury! : programId,
    payer: payer ?? programId,
    token_program: TOKEN_PROGRAM_ID,
    system_program: SystemProgram.programId,
    event_authority: eventAuthorityPda(programId),
    program: programId,
  };

  const data = Buffer.concat([
    Buffer.from(deposit.discriminator),
    Buffer.from([assetId]),
    Buffer.from(proof.root),
    ...proof.nullifiers.map((n) => Buffer.from(n)),
    ...proof.commitments.map((c) => Buffer.from(c)),
    ...proof.noteCiphertexts.map((note) => Buffer.from(note, "hex")),
    u64(amount),
    u64(fee),
    Buffer.from(proof.proofA),
    Buffer.from(proof.proofB),
    Buffer.from(proof.proofC),
  ]);

  return new TransactionInstruction({
    programId,
    data,
    keys: deposit.accounts.map((account: { name: string; writable?: boolean; signer?: boolean }) => {
      const pubkey = byName[account.name];
      if (!pubkey) throw new Error(`the IDL names an account this build doesn't know: ${account.name}`);
      // A left-out optional account stands in as the program id, which can't be writable.
      const absent = (account as { optional?: boolean }).optional === true && pubkey.equals(programId);
      return { pubkey, isWritable: account.writable === true && !absent, isSigner: account.signer === true && !absent };
    }),
  });
}

export function assetDepositInstructions(options: {
  programId: PublicKey;
  depositor: PublicKey;
  asset: PoolAsset;
  amount: bigint;
  proof: AssetDepositProof;
  /// The wallet's balance of the asset's token, in base units.
  held: bigint;
}): TransactionInstruction[] {
  const { depositor, asset, amount, held } = options;
  const instructions: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 })];

  if (asset.mint.equals(NATIVE_MINT) && held < amount) {
    const wrapped = getAssociatedTokenAddressSync(NATIVE_MINT, depositor, true);
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(depositor, wrapped, depositor, NATIVE_MINT),
      SystemProgram.transfer({ fromPubkey: depositor, toPubkey: wrapped, lamports: Number(amount - held) }),
      createSyncNativeInstruction(wrapped)
    );
  }

  instructions.push(poolDepositAssetInstruction(options));
  return instructions;
}

/// Base units from what the user typed, for a token with `decimals` places.
export function unitsFrom(typed: string, decimals: number): bigint {
  const trimmed = typed.trim();
  if (trimmed === "" || trimmed === "." || !/^\d*(\.\d*)?$/.test(trimmed)) {
    throw new Error("enter an amount, in numbers");
  }
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) {
    throw new Error(`this token has ${decimals} decimal places — ${trimmed} has ${fraction.length}`);
  }
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

export async function reshieldAssetFromStealth(options: {
  connection: import("@solana/web3.js").Connection;
  programId: PublicKey;
  wallet: PublicKey;
  asset: PoolAsset;
  amount: bigint;
  proof: AssetDepositProof;
  sign: (message: Uint8Array) => Promise<{ signature: Uint8Array; destination: string }>;
}): Promise<string> {
  const { connection, programId, wallet, asset, amount, proof, sign } = options;
  if (amount <= 0n) throw new Error("this wallet holds nothing to re-shield");

  const { ComputeBudgetProgram, Transaction } = await import("@solana/web3.js");
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const transaction = new Transaction({ feePayer: wallet, blockhash, lastValidBlockHeight })
    .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }))
    .add(poolDepositAssetInstruction({ programId, depositor: wallet, asset, amount, proof }));

  const { signature, destination } = await sign(transaction.compileMessage().serialize());
  if (destination !== wallet.toBase58()) throw new Error("the worker signed for a different wallet");
  transaction.addSignature(wallet, Buffer.from(signature));

  const sent = await connection.sendRawTransaction(transaction.serialize());
  await confirmByPolling(connection, sent, lastValidBlockHeight);
  return sent;
}

export class BlockhashExpiredError extends Error {
  constructor() {
    super("the transaction wasn't confirmed before its blockhash expired — nothing was sent twice, try again");
  }
}

/// Waits for a transaction to confirm **over HTTP**, by asking for its status until it has one.
export async function confirmByPolling(
  connection: Connection,
  signature: string,
  lastValidBlockHeight: number
): Promise<void> {
  const landed = async () => {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (status?.err) throw new Error(`the transaction failed on chain: ${JSON.stringify(status.err)}`);
    return !!status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized");
  };
  for (;;) {
    if (await landed()) return;
    if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      if (await landed()) return;
      throw new BlockhashExpiredError();
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}
