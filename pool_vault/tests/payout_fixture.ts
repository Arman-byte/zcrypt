// Fills in what a real intent carries to open an operation's payout commitment.

import { PublicKey } from "@solana/web3.js";
import { UnsettledJoinSplitOp } from "../federation/planner";
import { NO_RECIPIENT, maxPayout, payoutCommitment } from "../scripts/payout";

const SALT = Buffer.alloc(16, 0x42);

/// `op` as the federation would read it: a salt, a withdrawal's committed amount (the most it may
/// pay, unless the fixture names one), and the record's commitment to both.
export function withPayoutOpening(op: UnsettledJoinSplitOp): UnsettledJoinSplitOp {
  if (op.payoutCommitment || !op.action) return op;
  const withdrawal = op.action === "WithdrawToSolana";
  const most = maxPayout(op.owed, op.feeZat, op.withdrawFeeBps ?? 0);
  const payoutAmount = withdrawal ? op.payoutAmount ?? (most > 0n ? most : 0n) : undefined;
  let recipient = NO_RECIPIENT;
  if (withdrawal) {
    try {
      recipient = new PublicKey(op.recipient!);
    } catch {
      return { ...op, payoutSalt: SALT, payoutAmount, payoutCommitment: Buffer.alloc(32) };
    }
  }
  return {
    ...op,
    payoutSalt: SALT,
    payoutAmount,
    payoutCommitment: payoutCommitment({ recipient, amount: payoutAmount ?? 0n, salt: SALT }),
  };
}
