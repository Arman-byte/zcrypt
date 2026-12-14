// What a shielded operation actually asks for.

import { PublicKey } from "@solana/web3.js";

/// What the operation wants done with the value it takes out of the pool.
export enum OpAction {
  /// Pay a Solana wallet — a stealth address, normally.
  WithdrawToSolana = 1,
  /// Pay a Zcash shielded address; the federation sends it from its ZEC stock.
  ExitToZcash = 2,
  /// Keep the value in the pool: the outputs are the user's new notes, and only the relayer's fee leaves.
  Internal = 3,
  Cover = 4,
}

export const STEALTH_TOPUP_LAMPORTS = 30_000_000n;

/// The BN254 scalar field: a note key is a Poseidon output, so a value at or above this can't be one.
const BN254_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/// `JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN` in constants.rs.
export const JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN = 208;

/// What a join-split's encrypted intent carries.
export interface JoinSplitPayload {
  action: OpAction;
  recipient?: string;
  zcashAddress?: string;
  refundTo?: RefundAddress;
  /// What a withdrawal's wallet is paid, as committed (`scripts/payout.ts`). The commitment's salt
  /// isn't carried: both ends derive it from the envelope's key exchange.
  payoutAmount?: bigint;
}

/// A pool note address, as the intent carries it.
export interface RefundAddress {
  /// The note's owner key: a BN254 field element.
  notePubkey: bigint;
  /// X25519, 32 bytes: what the note's ciphertext is encrypted to.
  viewPubkey: Buffer;
}

const JS_ACTION = 0;
const JS_RECIPIENT = 1;
const JS_RECIPIENT_LEN = 32;
const JS_ADDRESS_LEN = JS_RECIPIENT + JS_RECIPIENT_LEN;
const JS_ADDRESS = JS_ADDRESS_LEN + 2;
const JS_REFUND_VIEW_LEN = 32;
const JS_REFUND_VIEW = JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN - JS_REFUND_VIEW_LEN;
/// A withdrawal names no Zcash address, so its payout amount sits where one would.
const JS_PAYOUT_AMOUNT = JS_ADDRESS;
/// The most an address may take, so the refund view key always has its room.
export const JOIN_SPLIT_ADDRESS_MAX = JS_REFUND_VIEW - JS_ADDRESS;

export function encodeJoinSplitPayload(payload: JoinSplitPayload): Buffer {
  const out = Buffer.alloc(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN);
  out[JS_ACTION] = payload.action;

  if (payload.refundTo) {
    if (payload.action !== OpAction.ExitToZcash) throw new Error("only an exit carries a refund address");
    if (payload.recipient) throw new Error("an exit names no Solana recipient");
    refundAddressProblemOrThrow(payload.refundTo);
    Buffer.from(payload.refundTo.notePubkey.toString(16).padStart(64, "0"), "hex").copy(out, JS_RECIPIENT);
    payload.refundTo.viewPubkey.copy(out, JS_REFUND_VIEW);
  } else if (payload.recipient) {
    const raw = new PublicKey(payload.recipient).toBuffer();
    raw.copy(out, JS_RECIPIENT);
  }

  const address = Buffer.from(payload.zcashAddress ?? "", "utf8");
  if (address.length > JOIN_SPLIT_ADDRESS_MAX) {
    throw new Error(
      `a Zcash address over ${JOIN_SPLIT_ADDRESS_MAX} bytes doesn't fit a join-split's intent ` +
        `(the transaction size limit sets this — see JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN). ` +
        `An Orchard-only unified address fits; one that also carries Sapling or a testnet transparent receiver does not.`
    );
  }
  out.writeUInt16LE(address.length, JS_ADDRESS_LEN);
  address.copy(out, JS_ADDRESS);

  if (payload.payoutAmount !== undefined) {
    if (payload.action !== OpAction.WithdrawToSolana) throw new Error("only a withdrawal pays a wallet");
    if (address.length > 0) throw new Error("a withdrawal names no Zcash address");
    out.writeBigUInt64LE(payload.payoutAmount, JS_PAYOUT_AMOUNT);
  }
  return out;
}

export function decodeJoinSplitPayload(plaintext: Buffer): JoinSplitPayload {
  if (plaintext.length !== JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN) {
    throw new Error(`a join-split intent is exactly ${JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN} bytes`);
  }
  const action = plaintext[JS_ACTION];
  if (
    action !== OpAction.WithdrawToSolana &&
    action !== OpAction.ExitToZcash &&
    action !== OpAction.Internal &&
    action !== OpAction.Cover
  ) {
    throw new Error(`unknown action ${action}`);
  }
  const addressLen = plaintext.readUInt16LE(JS_ADDRESS_LEN);
  if (addressLen > JOIN_SPLIT_ADDRESS_MAX) throw new Error("address length is out of range");

  const payload: JoinSplitPayload = { action };
  const slot = plaintext.subarray(JS_RECIPIENT, JS_RECIPIENT + JS_RECIPIENT_LEN);
  if (action === OpAction.ExitToZcash) {
    if (slot.some((byte) => byte !== 0)) {
      const refundTo = {
        notePubkey: BigInt("0x" + Buffer.from(slot).toString("hex")),
        viewPubkey: Buffer.from(plaintext.subarray(JS_REFUND_VIEW)),
      };
      // A malformed one is no refund address at all, never a guess at one.
      try {
        refundAddressProblemOrThrow(refundTo);
        payload.refundTo = refundTo;
      } catch {}
    }
  } else if (slot.some((byte) => byte !== 0)) {
    payload.recipient = new PublicKey(slot).toBase58();
  }
  if (addressLen > 0) payload.zcashAddress = plaintext.subarray(JS_ADDRESS, JS_ADDRESS + addressLen).toString("utf8");
  if (action === OpAction.WithdrawToSolana && addressLen === 0) {
    const amount = plaintext.readBigUInt64LE(JS_PAYOUT_AMOUNT);
    if (amount > 0n) payload.payoutAmount = amount;
  }
  return payload;
}

function refundAddressProblemOrThrow(address: RefundAddress): void {
  if (address.notePubkey <= 0n || address.notePubkey >= BN254_SCALAR_FIELD) {
    throw new Error("the refund note key is not a nonzero BN254 field element");
  }
  if (address.viewPubkey.length !== JS_REFUND_VIEW_LEN || !address.viewPubkey.some((byte) => byte !== 0)) {
    throw new Error(`the refund view key must be ${JS_REFUND_VIEW_LEN} nonzero bytes`);
  }
}
