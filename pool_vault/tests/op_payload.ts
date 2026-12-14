//! The join-split intent.

import { assert } from "chai";
import { Keypair } from "@solana/web3.js";
import {
  JOIN_SPLIT_ADDRESS_MAX,
  JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN,
  OpAction,
  decodeJoinSplitPayload,
  encodeJoinSplitPayload,
} from "../federation/op_payload";

/// A stealth wallet's address.
const WALLET = Keypair.generate().publicKey.toBase58();
/// An Orchard-only unified address, the longest thing an intent carries.
const UA = `u1${"q".repeat(104)}`;
const BN254_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

describe("the join-split intent", () => {
  it("round-trips a withdrawal", () => {
    const decoded = decodeJoinSplitPayload(encodeJoinSplitPayload({ action: OpAction.WithdrawToSolana, recipient: WALLET }));
    assert.deepEqual(decoded, { action: OpAction.WithdrawToSolana, recipient: WALLET });
  });

  it("round-trips an exit to Zcash", () => {
    const decoded = decodeJoinSplitPayload(encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA }));
    assert.deepEqual(decoded, { action: OpAction.ExitToZcash, zcashAddress: UA });
  });

  it("round-trips an internal transfer and a cover, which name nobody", () => {
    for (const action of [OpAction.Internal, OpAction.Cover]) {
      assert.deepEqual(decodeJoinSplitPayload(encodeJoinSplitPayload({ action })), { action });
    }
  });

  it("encodes every action to the same length, whatever it carries", () => {
    const lengths = [
      encodeJoinSplitPayload({ action: OpAction.WithdrawToSolana, recipient: WALLET }),
      encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA }),
      encodeJoinSplitPayload({ action: OpAction.Internal }),
      encodeJoinSplitPayload({ action: OpAction.Cover }),
    ].map((bytes) => bytes.length);
    assert.deepEqual(lengths, Array(4).fill(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN));
  });

  it("pads with zeros, so the bytes past the content carry nothing", () => {
    const bytes = encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: "u1short" });
    // action, the empty recipient slot, the length and the address; then zeros.
    assert.isTrue(bytes.subarray(1 + 32 + 2 + 7).every((byte) => byte === 0));
  });

  it("refuses a plaintext that is not the fixed length", () => {
    assert.throws(() => decodeJoinSplitPayload(Buffer.alloc(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN - 1)), /exactly/);
    assert.throws(() => decodeJoinSplitPayload(Buffer.alloc(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN + 1)), /exactly/);
  });

  it("refuses an unknown action, rather than guessing what to do with the value", () => {
    const bytes = encodeJoinSplitPayload({ action: OpAction.Internal });
    bytes[0] = 9;
    assert.throws(() => decodeJoinSplitPayload(bytes), /unknown action/);
  });

  it("refuses a Zcash address that doesn't fit, rather than truncating it", () => {
    assert.throws(
      () => encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: `u1${"q".repeat(JOIN_SPLIT_ADDRESS_MAX)}` }),
      /doesn't fit/
    );
  });

  it("refuses a length field pointing past the intent", () => {
    const bytes = encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA });
    bytes.writeUInt16LE(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN, 1 + 32);
    assert.throws(() => decodeJoinSplitPayload(bytes), /out of range/);
  });
});

describe("the join-split intent's payout amount", () => {
  it("round-trips a withdrawal's committed amount", () => {
    const payload = { action: OpAction.WithdrawToSolana, recipient: WALLET, payoutAmount: 123_456n };
    assert.deepEqual(decodeJoinSplitPayload(encodeJoinSplitPayload(payload)), payload);
  });

  it("puts a payout amount only on a withdrawal", () => {
    assert.throws(() => encodeJoinSplitPayload({ action: OpAction.Cover, payoutAmount: 1n }), /only a withdrawal/);
  });
});

describe("the join-split intent's refund address", () => {
  const refundTo = { notePubkey: BigInt("0x" + "0a".repeat(31)), viewPubkey: Buffer.alloc(32, 9) };

  it("round-trips an exit with the note address its value goes back to", () => {
    const encoded = encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA, refundTo });
    assert.lengthOf(encoded, JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN, "the same fixed length as every intent");
    const payload = decodeJoinSplitPayload(encoded);
    assert.equal(payload.zcashAddress, UA);
    assert.equal(payload.refundTo?.notePubkey, refundTo.notePubkey);
    assert.deepEqual(payload.refundTo?.viewPubkey, refundTo.viewPubkey);
    assert.isUndefined(payload.recipient, "the exit's recipient slot is its refund key, not a wallet");
  });

  it("reads an exit from before refund addresses as having none", () => {
    const payload = decodeJoinSplitPayload(encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA }));
    assert.isUndefined(payload.refundTo);
    assert.equal(payload.zcashAddress, UA);
  });

  it("leaves the Zcash address 141 bytes — room for an Orchard address, not past the refund key", () => {
    assert.equal(JOIN_SPLIT_ADDRESS_MAX, 141);
    const longest = "u".repeat(JOIN_SPLIT_ADDRESS_MAX);
    assert.equal(decodeJoinSplitPayload(encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: longest, refundTo })).zcashAddress, longest);
    assert.throws(
      () => encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: "u".repeat(142), refundTo }),
      /doesn't fit/
    );
  });

  it("puts a refund address only on an exit, and only a usable one", () => {
    assert.throws(() => encodeJoinSplitPayload({ action: OpAction.Cover, refundTo }), /only an exit/);
    assert.throws(
      () => encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA, refundTo: { ...refundTo, notePubkey: BN254_SCALAR_FIELD } }),
      /field element/
    );
    assert.throws(
      () => encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA, refundTo: { ...refundTo, viewPubkey: Buffer.alloc(32) } }),
      /nonzero/
    );
  });

  it("decodes a malformed refund key as no refund address, never a guess", () => {
    const encoded = encodeJoinSplitPayload({ action: OpAction.ExitToZcash, zcashAddress: UA, refundTo });
    encoded.fill(0, JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN - 32);
    assert.isUndefined(decodeJoinSplitPayload(encoded).refundTo);
  });
});
