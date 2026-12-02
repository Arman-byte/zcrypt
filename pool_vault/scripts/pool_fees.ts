// Pool asset fees (state.rs `SplPoolAsset`, set by `set_pool_asset_fees`).

/// 20 bps on withdrawals to a Solana wallet; no deposit fee.
export const DEFAULT_WITHDRAW_FEE_BPS = 20;
export const DEFAULT_DEPOSIT_FEE_BPS = 0;

/// The program's `deposit_fee`: what a deposit of `amount` pays the asset's treasury, rounded down.
export function poolDepositFee(amount: bigint, depositFeeBps: number): bigint {
  return (amount * BigInt(depositFeeBps)) / 10_000n;
}

export function poolWithdrawalFee(net: bigint, withdrawFeeBps: number): bigint {
  return (net * BigInt(withdrawFeeBps)) / 10_000n;
}

/// The smallest amount that leaves `after` once a rounded-down `bps` fee is taken from it.
export function amountBeforeFee(after: bigint, bps: number): bigint {
  const kept = 10_000n - BigInt(bps);
  let before = (after * 10_000n + kept - 1n) / kept;
  while (before > after && before - 1n - (((before - 1n) * BigInt(bps)) / 10_000n) >= after) before -= 1n;
  return before;
}

export const POOL_FEE_GRACE_SECS = 3_600;

/// The withdrawal fee for an operation created on chain at `createdAt` (unix seconds).
export function withdrawFeeBpsAt(
  asset: { withdrawFeeBps: number; prevWithdrawFeeBps: number; withdrawFeeChangedAt: number },
  createdAt: number
): number {
  if (createdAt < asset.withdrawFeeChangedAt + POOL_FEE_GRACE_SECS) {
    return Math.min(asset.withdrawFeeBps, asset.prevWithdrawFeeBps);
  }
  return asset.withdrawFeeBps;
}
