// Spending a hidden-value note: proving it, and asking the relayer to move it.

import { PublicKey } from "@solana/web3.js";
import { OpAction } from "@repo/federation/op_payload";
import type { JoinSplitProvingArtifacts } from "@repo/scripts/join_split";
import { JoinSplitRequest, RelayerClient } from "../api/relayer";
import { JOIN_SPLIT_CIRCUIT } from "../config";
import { maxPayout } from "@repo/scripts/payout";
import { poolWorker } from "./prover";

/// Which notes to spend, and the asset they are in.
export interface SpendableAssetNotes {
  assetId: number;
  leaves: string[];
  notes: string[];
  /// Leaf indices, one or two.
  spend: number[];
}

export interface SpendOptions {
  compliancePublicKey: Uint8Array;
  relayerKey: PublicKey;
  fee: bigint;
  /// What leaves the pool: what the recipient gets, plus the fee.
  owed: bigint;
  onWaiting?: () => void;
  artifacts?: JoinSplitProvingArtifacts;
}

export function warmJoinSplitProver(): void {
  poolWorker.warm(JOIN_SPLIT_CIRCUIT);
}

/// Pays `owed` less the relayer and withdrawal fees out to a fresh stealth wallet, and keeps the rest as
/// a new note. The amount is committed in the proof: settlement pays exactly it, whoever settles.
export async function withdrawFromPool(
  relayer: RelayerClient,
  spendable: SpendableAssetNotes,
  options: SpendOptions & { withdrawFeeBps: number }
): Promise<{ signature: string; destination: PublicKey; amount: bigint }> {
  const amount = maxPayout(options.owed, options.fee, options.withdrawFeeBps);
  const { signature, destination } = await submit(relayer, spendable, options, {
    action: OpAction.WithdrawToSolana,
  }, amount);
  if (!destination) throw new Error("the prover didn't say where the withdrawal goes");
  return { signature, destination: new PublicKey(destination), amount };
}

export async function exitFromPool(
  relayer: RelayerClient,
  spendable: SpendableAssetNotes,
  options: SpendOptions & { zcashAddress: string }
): Promise<{ signature: string }> {
  return submit(relayer, spendable, options, {
    action: OpAction.ExitToZcash,
    zcashAddress: options.zcashAddress,
  });
}

async function submit(
  relayer: RelayerClient,
  spendable: SpendableAssetNotes,
  options: SpendOptions,
  intent: { action: number; recipient?: string; zcashAddress?: string },
  payoutAmount?: bigint
): Promise<{ signature: string; destination?: string }> {
  const proved = await poolWorker.joinSplitProve({
    assetId: spendable.assetId,
    leaves: spendable.leaves,
    notes: spendable.notes,
    spend: spendable.spend,
    owed: options.owed.toString(),
    signer: options.relayerKey.toBase58(),
    fee: options.fee.toString(),
    ...(payoutAmount === undefined ? {} : { payoutAmount: payoutAmount.toString() }),
    intent,
    compliancePublicKey: options.compliancePublicKey,
    artifacts: options.artifacts,
    circuit: JOIN_SPLIT_CIRCUIT,
  });

  if (!proved.ephemeralPubkey || !proved.iv || !proved.ciphertext || !proved.tag || !proved.payoutCommitment) {
    throw new Error("the prover returned no encrypted intent");
  }
  const request: JoinSplitRequest = {
    assetId: spendable.assetId,
    root: proved.root,
    nullifiers: proved.nullifiers,
    commitments: proved.commitments,
    notes: proved.noteCiphertexts.map((note) => [...Buffer.from(note, "hex")]),
    owed: options.owed.toString(),
    fee: options.fee.toString(),
    proofA: proved.proofA,
    proofB: proved.proofB,
    proofC: proved.proofC,
    ephemeralPubkey: proved.ephemeralPubkey,
    iv: proved.iv,
    ciphertext: proved.ciphertext,
    tag: proved.tag,
    payoutCommitment: proved.payoutCommitment,
  };

  options.onWaiting?.();
  const { signature } = await relayer.joinSplit(request);
  return { signature, destination: proved.destination };
}
