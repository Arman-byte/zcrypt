// A join-split's payout commitment (programs/zcrypt/src/payout.rs).

import { createHash } from "crypto";
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { poolWithdrawalFee } from "./pool_fees";

const COMMITMENT_DOMAIN = Buffer.from("zcrypt_payout_v1");
const SALT_DOMAIN = Buffer.from("zcrypt_payout_salt_v2");
const EPHEMERAL_DOMAIN = Buffer.from("zcrypt_join_split_ephemeral_v1");
export const PAYOUT_SALT_LEN = 16;

/// `SELF_SETTLE_DELAY_SECS` in constants.rs.
export const SELF_SETTLE_DELAY_SECS = 86_400;

export interface PayoutOpening {
  /// The wallet paid, or the default key when the operation pays no wallet.
  recipient: PublicKey;
  amount: bigint;
  salt: Buffer;
}

export const NO_RECIPIENT = PublicKey.default;

export function payoutCommitment(opening: PayoutOpening): Buffer {
  if (opening.salt.length !== PAYOUT_SALT_LEN) throw new Error(`a payout salt is ${PAYOUT_SALT_LEN} bytes`);
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(opening.amount);
  return createHash("sha256")
    .update(COMMITMENT_DOMAIN)
    .update(opening.recipient.toBuffer())
    .update(amount)
    .update(opening.salt)
    .digest();
}

/// The envelope's ephemeral X25519 key, derived from the view key so the owner can re-derive the payout salt.
export function joinSplitEphemeralKey(viewPrivate: Buffer, assetId: number, leafIndex: number): Uint8Array {
  const where = Buffer.alloc(5);
  where.writeUInt8(assetId, 0);
  where.writeUInt32LE(leafIndex, 1);
  return Uint8Array.from(createHash("sha256").update(EPHEMERAL_DOMAIN).update(viewPrivate).update(where).digest());
}

/// The payout commitment's salt, derived from the envelope's shared secret.
export function payoutSalt(sharedSecret: Buffer, ephemeralPubkey: Buffer): Buffer {
  return createHash("sha256").update(SALT_DOMAIN).update(sharedSecret).update(ephemeralPubkey).digest().subarray(0, PAYOUT_SALT_LEN);
}

/// The most a withdrawal may pay its wallet (`payout::max_payout`).
export function maxPayout(owed: bigint, relayerFee: bigint, withdrawFeeBps: number): bigint {
  const net = owed - relayerFee;
  return net - poolWithdrawalFee(net, withdrawFeeBps);
}

export function openingArg(opening: PayoutOpening) {
  return { recipient: opening.recipient, amount: new BN(opening.amount.toString()), salt: [...opening.salt] };
}
