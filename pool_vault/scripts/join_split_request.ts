import { PublicKey } from "@solana/web3.js";
import { JoinSplitPayload, OpAction, encodeJoinSplitPayload } from "../federation/op_payload";
import {
  BuiltNote,
  ClientAssetTree,
  JoinSplitProvingArtifacts,
  NoteAddress,
  NoteViewingKey,
  emptyNote,
  encryptNote,
  generateJoinSplitProof,
  joinSplitExtDataHash,
} from "./join_split";
import { encryptComplianceEnvelope, senderSharedSecret } from "./stealth";
import { shieldedPayloadHash } from "./sol_pool";
import { NO_RECIPIENT, joinSplitEphemeralKey, payoutCommitment, payoutSalt } from "./payout";

/// What `Relayer.joinSplit` and the relayer server's `/v1/join-split` accept.
export interface JoinSplitRequestBody {
  assetId: number;
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  /// The two encrypted notes, one per output.
  notes: number[][];
  owed: string;
  fee: string;
  proofA: number[];
  proofB: number[];
  proofC: number[];
  ephemeralPubkey: number[];
  iv: number[];
  /// Always exactly `JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN` bytes, whatever the action.
  ciphertext: number[];
  tag: number[];
  /// `scripts/payout.ts`: who settlement must pay, and how much, committed and bound into the proof.
  payoutCommitment: number[];
}

export interface JoinSplitSpend {
  assetId: number;
  /// The notes being spent and where each sits.
  inputs: { note: BuiltNote; leafIndex: number }[];
  tree: ClientAssetTree;
}

export interface JoinSplitOutputs {
  /// Who the payment output is addressed to, if anyone.
  payTo?: NoteAddress;
  payAmount?: bigint;
}

/// A fresh field element for an unused input slot's key and blinding.
function randomScalar(random: (n: number) => Uint8Array): bigint {
  const bytes = random(32);
  bytes[0] = 0; // keeps the value inside BN254's scalar field
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

/// Proves a join-split for `intent` and returns the request the relayer takes.
export async function buildJoinSplitRequest(
  spend: JoinSplitSpend,
  options: {
    viewing: NoteViewingKey;
    intent: JoinSplitPayload;
    compliancePublicKey: Uint8Array;
    relayer: PublicKey;
    fee: bigint;
    /// What leaves the pool: the recipient's share plus the fee.
    owed: bigint;
    /// What a withdrawal's wallet receives: `owed` less the relayer and withdrawal fees.
    payoutAmount?: bigint;
    outputs?: JoinSplitOutputs;
    artifacts?: JoinSplitProvingArtifacts;
    random?: (n: number) => Uint8Array;
  }
): Promise<JoinSplitRequestBody> {
  const random = options.random ?? ((n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)));
  if (spend.inputs.length === 0) throw new Error("a join-split spends one or two notes");
  const withdrawal = options.intent.action === OpAction.WithdrawToSolana;
  if (withdrawal && (!options.intent.recipient || options.payoutAmount === undefined)) {
    throw new Error("a withdrawal names its wallet and what that wallet is paid");
  }
  if (!withdrawal && options.payoutAmount !== undefined) throw new Error("only a withdrawal pays a wallet");
  if (withdrawal && options.payoutAmount! > options.owed - options.fee) {
    throw new Error("a withdrawal can't pay its wallet more than it takes out less the relayer fee");
  }
  const compliancePublicKey = Buffer.from(options.compliancePublicKey);
  const ephemeral = joinSplitEphemeralKey(options.viewing.viewPrivate, spend.assetId, spend.inputs[0].leafIndex);
  const intent: JoinSplitPayload = {
    ...(options.intent.action === OpAction.ExitToZcash && !options.intent.refundTo
      ? { ...options.intent, refundTo: options.viewing.address }
      : options.intent),
    ...(withdrawal ? { payoutAmount: options.payoutAmount } : {}),
  };
  const envelope = encryptComplianceEnvelope(compliancePublicKey, encodeJoinSplitPayload(intent), ephemeral);
  const salt = payoutSalt(senderSharedSecret(ephemeral, compliancePublicKey), envelope.ephemeralPubkey);
  const opening = withdrawal
    ? { recipient: new PublicKey(options.intent.recipient!), amount: options.payoutAmount!, salt }
    : { recipient: NO_RECIPIENT, amount: 0n, salt };
  const commitment = payoutCommitment(opening);
  const payload = {
    ephemeralPubkey: envelope.ephemeralPubkey,
    iv: envelope.iv,
    ciphertext: envelope.ciphertext,
    tag: envelope.tag,
  };

  const inputs = [...spend.inputs];
  if (inputs.length === 0 || inputs.length > 2) throw new Error("a join-split spends one or two notes");
  while (inputs.length < 2) {
    inputs.push({ note: await emptyNote(randomScalar(random), randomScalar(random)), leafIndex: 0 });
  }

  const held = inputs.reduce((sum, input) => sum + input.note.amount, 0n);
  const payAmount = options.outputs?.payAmount ?? 0n;
  const change = held - options.owed - payAmount;
  if (change < 0n) {
    throw new Error(`these notes hold ${held}, which is less than ${options.owed} out plus ${payAmount} paid`);
  }

  const first = options.outputs?.payTo
    ? await encryptNote(options.outputs.payTo, payAmount)
    : await encryptNote(options.viewing.address, 0n, options.viewing.privateKey);
  const second = await encryptNote(options.viewing.address, change, options.viewing.privateKey);
  const notes = [first.ciphertext, second.ciphertext];

  const extDataHash = await joinSplitExtDataHash(
    spend.assetId,
    options.relayer,
    options.fee,
    shieldedPayloadHash(payload),
    notes,
    commitment
  );
  const proof = await generateJoinSplitProof(
    [inputs[0], inputs[1]],
    [first.note, second.note],
    spend.tree,
    extDataHash,
    { owed: options.owed, artifacts: options.artifacts }
  );

  return {
    assetId: spend.assetId,
    root: proof.root,
    nullifiers: proof.nullifiers,
    commitments: proof.commitments,
    notes: notes.map((note) => [...note]),
    owed: options.owed.toString(),
    fee: options.fee.toString(),
    proofA: proof.proofA,
    proofB: proof.proofB,
    proofC: proof.proofC,
    ephemeralPubkey: [...envelope.ephemeralPubkey],
    iv: [...envelope.iv],
    ciphertext: [...envelope.ciphertext],
    tag: [...envelope.tag],
    payoutCommitment: [...commitment],
  };
}
