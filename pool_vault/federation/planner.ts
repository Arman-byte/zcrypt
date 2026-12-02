// Pure planning logic for the federation, kept free of network calls so it can be tested directly.

import { poolWithdrawalFee } from "../scripts/pool_fees";

export const ASSETS = { ZEC: "ZEC", SOL: "SOL", USDC: "USDC" } as const;
export type Asset = (typeof ASSETS)[keyof typeof ASSETS];

export interface RejectedDeposit {
  txid: string;
  outputIndex: number;
  reason: string;
  valueZat: bigint;
  refundAddress: string | null;
}

export interface PendingExit {
  /// The exit operation's record address.
  id: string;
  /// What the federation received, or null if it can't be paid out.
  asset: Asset | null;
  /// The asset's base units (lamports, or the mint's): what the join-split took out less the relayer fee.
  amount: bigint;
  zcashAddress: string;
  /// The request's on-chain `requested_at` (unix seconds, cluster clock).
  requestedAt: number;
  problem?: string;
}

export interface PricedExit extends PendingExit {
  zecValueZat: bigint;
}

export interface ExitPayout {
  id: string;
  payoutZat: bigint;
  feeBps: number;
}

export interface ExitBatch {
  payouts: ExitPayout[];
  totalZat: bigint;
  belowAnonymityFloor: boolean;
}

/// Exits intentionally *not* paid yet: too few to hide each payout among.
export interface HeldExits {
  exitCount: number;
  /// How many more exits are needed before paying on their own.
  needed: number;
  /// How long the oldest has waited, in seconds.
  oldestWaitSeconds: number;
}

export interface ExitPlan {
  batch: ExitBatch | null;
  held: HeldExits | null;
  /// Exits that are due but that the free Zcash stock doesn't cover yet.
  waitingForStock: number;
}

/// An exit's Zcash payout: its ZEC value less the fee, rounded down.
export function payoutZat(zecValueZat: bigint, feeBps: number): bigint {
  return (zecValueZat * BigInt(10_000 - feeBps)) / 10_000n;
}

export function planExitPayouts(
  exits: PricedExit[],
  options: {
    /// Current time, unix seconds.
    nowSeconds: number;
    /// The fee each exit pays (see `exitFeeFor`).
    exitFeeBps: (exit: PricedExit) => number;
    /// Anonymity-set floor. Defaults to 1 (no floor).
    minExitBatchSize?: number;
    /// Pay an undersized group once its oldest exit has waited this many seconds.
    maxExitHoldSeconds?: number;
    /// Free ZEC in the Zcash stock, net of the payout's network fee.
    zcashStockZat?: bigint;
  }
): ExitPlan {
  if (exits.length === 0) return { batch: null, held: null, waitingForStock: 0 };
  const oldestFirst = [...exits].sort((a, b) => a.requestedAt - b.requestedAt);
  const oldestWaitSeconds = options.nowSeconds - oldestFirst[0].requestedAt;
  const floor = Math.max(1, options.minExitBatchSize ?? 1);
  const timedOut = options.maxExitHoldSeconds !== undefined && oldestWaitSeconds >= options.maxExitHoldSeconds;
  if (exits.length < floor && !timedOut) {
    return { batch: null, held: { exitCount: exits.length, needed: floor - exits.length, oldestWaitSeconds }, waitingForStock: 0 };
  }

  const payouts: ExitPayout[] = [];
  let totalZat = 0n;
  for (const exit of oldestFirst) {
    const feeBps = options.exitFeeBps(exit);
    const payout = payoutZat(exit.zecValueZat, feeBps);
    // Strictly oldest first: a smaller, younger exit never jumps the queue.
    if (options.zcashStockZat !== undefined && totalZat + payout > options.zcashStockZat) break;
    payouts.push({ id: exit.id, payoutZat: payout, feeBps });
    totalZat += payout;
  }
  if (payouts.length === 0 || (payouts.length < floor && !timedOut)) {
    return { batch: null, held: null, waitingForStock: exits.length };
  }
  return {
    batch: { payouts, totalZat, belowAnonymityFloor: payouts.length < floor },
    held: null,
    waitingForStock: exits.length - payouts.length,
  };
}

export function splitSwapProceeds(
  requests: { id: string; amount: bigint }[],
  receivedZat: bigint
): { id: string; zecValueZat: bigint }[] {
  const total = requests.reduce((sum, request) => sum + request.amount, 0n);
  if (total === 0n) throw new Error("swap has no value");
  return requests.map((request) => ({ id: request.id, zecValueZat: (receivedZat * request.amount) / total }));
}

export type OpActionName = "WithdrawToSolana" | "ExitToZcash" | "Internal" | "Cover";

/// One operation's share of a settlement batch: what the vault pays, and to which wallet.
export interface SettlementPayout {
  id: string;
  recipient: string;
  amountZat: bigint;
}

/// One join-split operation waiting to be paid.
export interface UnsettledJoinSplitOp {
  /// The operation's record address.
  id: string;
  assetId: number;
  owed: bigint;
  feeZat: bigint;
  withdrawFeeBps?: number;
  createdAt: number;
  /// From the decrypted intent. Undefined when it could not be read.
  action?: OpActionName;
  /// The wallet to pay, for a withdrawal.
  recipient?: string;
  /// Where to pay, for an exit to Zcash.
  zcashAddress?: string;
  refundTo?: { notePubkey: Buffer; viewPubkey: Buffer };
  /// Set when something about this operation already needs a person.
  problem?: string;
  /// Which token the asset holds, or null for a mint the federation can't price.
  asset?: Asset | null;
}

export interface JoinSplitSettlementBatch {
  assetId: number;
  opIds: string[];
  payouts: SettlementPayout[];
  /// What the batch pays users: the payouts' total.
  totalZat: bigint;
  operatorZat: bigint;
  /// The withdrawal fees' share of `operatorZat`: the protocol's revenue.
  withdrawFeeValue: bigint;
  /// The relayer's covers' share of `operatorZat`.
  coverValue: bigint;
}

export interface JoinSplitSettlementPlan {
  batches: JoinSplitSettlementBatch[];
  needsReview: { id: string; problem: string }[];
}

/// Groups join-split operations into one batch per asset.
export function planJoinSplitSettlement(
  ops: UnsettledJoinSplitOp[],
  options: {
    /// Omitted means the fee is paid; false leaves it in the vault, which only tests should do.
    payRelayerFee?: boolean;
  } = {}
): JoinSplitSettlementPlan {
  const needsReview: { id: string; problem: string }[] = [];
  const byAsset = new Map<
    number,
    {
      opIds: string[];
      payouts: SettlementPayout[];
      totalZat: bigint;
      operatorZat: bigint;
      withdrawFeeValue: bigint;
      coverValue: bigint;
    }
  >();

  // Oldest first, so a long-waiting operation is never repeatedly passed over.
  for (const op of [...ops].sort((a, b) => a.createdAt - b.createdAt)) {
    const problem = joinSplitSettlementProblem(op);
    if (problem) {
      needsReview.push({ id: op.id, problem });
      continue;
    }

    const asset = byAsset.get(op.assetId) ?? {
      opIds: [],
      payouts: [],
      totalZat: 0n,
      operatorZat: 0n,
      withdrawFeeValue: 0n,
      coverValue: 0n,
    };
    asset.opIds.push(op.id);
    if (op.action === "WithdrawToSolana") {
      const net = options.payRelayerFee === false ? op.owed : op.owed - op.feeZat;
      const withdrawFee = poolWithdrawalFee(net, op.withdrawFeeBps ?? 0);
      const amountZat = net - withdrawFee;
      asset.withdrawFeeValue += withdrawFee;
      if (amountZat > 0n) {
        asset.payouts.push({ id: op.id, recipient: op.recipient!, amountZat });
        asset.totalZat += amountZat;
      }
      asset.operatorZat += op.owed - amountZat;
    } else {
      asset.operatorZat += op.owed;
      if (op.action === "Cover") asset.coverValue += op.owed;
    }
    byAsset.set(op.assetId, asset);
  }

  const batches = [...byAsset.entries()]
    .sort(([a], [b]) => a - b)
    .map(([assetId, batch]) => ({ assetId, ...batch }));
  return { batches, needsReview };
}

/// Why a join-split operation can't go into a batch, or null if it can.
function joinSplitSettlementProblem(op: UnsettledJoinSplitOp): string | null {
  if (op.problem) return op.problem;
  if (!op.action) return "payload could not be decrypted";
  if (op.feeZat > op.owed) return `relayer fee ${op.feeZat} exceeds what the operation takes out (${op.owed})`;
  if (op.action === "WithdrawToSolana") {
    if (!op.recipient) return "withdrawal names no recipient";
    return null;
  }
  if (op.action === "Internal" && op.owed !== op.feeZat) {
    // The circuit lets an operation take value out without naming anyone; the intent says it is internal.
    return `internal operation takes ${op.owed} out of the pool but its fee is only ${op.feeZat}`;
  }
  return null;
}
