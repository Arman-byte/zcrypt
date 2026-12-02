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
import { encryptComplianceEnvelope } from "./stealth";
import { shieldedPayloadHash } from "./sol_pool";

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
    outputs?: JoinSplitOutputs;
    artifacts?: JoinSplitProvingArtifacts;
    random?: (n: number) => Uint8Array;
  }
): Promise<JoinSplitRequestBody> {
  const random = options.random ?? ((n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)));
  const intent =
    options.intent.action === OpAction.ExitToZcash && !options.intent.refundTo
      ? { ...options.intent, refundTo: options.viewing.address }
      : options.intent;
  const envelope = encryptComplianceEnvelope(Buffer.from(options.compliancePublicKey), encodeJoinSplitPayload(intent));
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
    notes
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
  };
}
