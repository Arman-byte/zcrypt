// Giving an unpayable exit's value back.

import type { UnsettledJoinSplitOp } from "./planner";

export function exitRefundReason(op: UnsettledJoinSplitOp, addressProblem: string | null): string | null {
  if (op.action !== "ExitToZcash" || op.problem || !op.asset) return null;
  if (!op.zcashAddress) return "it names no Zcash address";
  if (addressProblem) return `Zcash payout address rejected: ${addressProblem}`;
  return null;
}

export function exitRefundReasonWithoutZcash(op: UnsettledJoinSplitOp): string | null {
  if (op.action !== "ExitToZcash" || op.problem || !op.asset) return null;
  return "the Zcash bridge is off";
}

/// What a refund gives back: the exit's `owed` less the relayer's fee.
export function exitRefundAmount(op: UnsettledJoinSplitOp): bigint {
  const amount = op.owed - op.feeZat;
  return amount > 0n ? amount : 0n;
}
