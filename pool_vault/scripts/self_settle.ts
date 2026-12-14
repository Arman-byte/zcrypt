// Settles a user's own withdrawal the operator hasn't, from the wallet's note keys and the chain alone.

import { Program } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import type { Zcrypt } from "../target/types/zcrypt";
import { OpAction, decodeJoinSplitPayload } from "../federation/op_payload";
import { NoteViewingKey, joinSplitOpRecordPda, poolAssetVaultPda, splPoolAssetPda } from "./join_split";
import { PayoutOpening, SELF_SETTLE_DELAY_SECS, joinSplitEphemeralKey, openingArg, payoutCommitment, payoutSalt } from "./payout";
import { openComplianceEnvelope, senderSharedSecret } from "./stealth";

export interface StuckWithdrawal {
  record: PublicKey;
  assetId: number;
  opening: PayoutOpening;
  owed: bigint;
  createdAt: number;
  /// When the program lets the owner settle it (unix seconds).
  settleableAt: number;
}

/// This wallet's unsettled withdrawals; reads every pending record so the RPC can't tell which are ours.
export async function findStuckWithdrawals(args: {
  program: Program<Zcrypt>;
  viewing: NoteViewingKey;
  compliancePublicKey: Buffer;
  assetId: number;
  spentLeaves: { leafIndex: number; nullifier: string }[];
}): Promise<StuckWithdrawal[]> {
  const { program, viewing, compliancePublicKey, assetId } = args;
  const pending = new Map(
    (await program.account.joinSplitOpRecord.all()).map((entry) => [entry.publicKey.toBase58(), entry.account])
  );
  const found: StuckWithdrawal[] = [];
  for (const leaf of args.spentLeaves) {
    const record = joinSplitOpRecordPda(program.programId, [...Buffer.from(leaf.nullifier, "hex")]);
    const account = pending.get(record.toBase58());
    if (!account || account.assetId !== assetId) continue;

    const ephemeral = joinSplitEphemeralKey(viewing.viewPrivate, assetId, leaf.leafIndex);
    const shared = senderSharedSecret(ephemeral, compliancePublicKey);
    const ephemeralPubkey = Buffer.from(account.ephemeralPubkey);
    let intent;
    try {
      intent = decodeJoinSplitPayload(
        openComplianceEnvelope(shared, {
          ephemeralPubkey,
          iv: Buffer.from(account.iv),
          ciphertext: Buffer.from(account.ciphertext),
          tag: Buffer.from(account.tag),
        })
      );
    } catch {
      continue; // spent as the second input of someone else's operation, or not this wallet's envelope
    }
    if (intent.action !== OpAction.WithdrawToSolana || !intent.recipient) continue;
    const opening = {
      recipient: new PublicKey(intent.recipient),
      amount: intent.payoutAmount ?? 0n,
      salt: payoutSalt(shared, ephemeralPubkey),
    };
    if (!payoutCommitment(opening).equals(Buffer.from(account.payoutCommitment))) continue;
    const createdAt = account.createdAt.toNumber();
    found.push({
      record,
      assetId,
      opening,
      owed: BigInt(account.owed.toString()),
      createdAt,
      settleableAt: createdAt + SELF_SETTLE_DELAY_SECS,
    });
  }
  return found;
}

/// Settles one stuck withdrawal; `caller` pays the fees and is seen beside the withdrawal.
export async function selfSettleWithdrawal(program: Program<Zcrypt>, caller: Keypair, stuck: StuckWithdrawal): Promise<string> {
  const splPoolAsset = splPoolAssetPda(program.programId, stuck.assetId);
  const asset = await program.account.splPoolAsset.fetch(splPoolAsset);
  const federationConfig = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], program.programId)[0];
  const { operator } = await program.account.solFederationConfig.fetch(federationConfig);
  const record = await program.account.joinSplitOpRecord.fetch(stuck.record);
  const recipientToken = getAssociatedTokenAddressSync(asset.mint, stuck.opening.recipient, true);
  const operatorToken = getAssociatedTokenAddressSync(asset.mint, operator, true);

  return program.methods
    .selfSettleJoinSplit(stuck.assetId, openingArg(stuck.opening))
    .accountsPartial({
      caller: caller.publicKey,
      federationConfig,
      splPoolAsset,
      mint: asset.mint,
      poolTokenVault: poolAssetVaultPda(program.programId, stuck.assetId),
      joinSplitOpRecord: stuck.record,
      payer: record.payer,
      recipientToken,
      operatorToken,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .preInstructions([
      createAssociatedTokenAccountIdempotentInstruction(caller.publicKey, recipientToken, stuck.opening.recipient, asset.mint),
      createAssociatedTokenAccountIdempotentInstruction(caller.publicKey, operatorToken, operator, asset.mint),
    ])
    .signers([caller])
    .rpc({ commitment: "confirmed" });
}
