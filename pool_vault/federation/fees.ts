// Direction-based fees.

export interface FeePolicy {
  /// Both directions' fee while the stocks sit at the target split.
  baseFeeBps: number;
  maxAdjustBps: number;
  /// Fees are multiples of this away from the base, so small drifts in stock don't change them.
  stepBps: number;
  /// The lowest fee either direction can reach. Negative allows rebates.
  minFeeBps: number;
  /// The share of the free stock that should sit on Solana, between 0 and 1.
  targetSolanaShare: number;
  /// How long a superseded fee is still honored, in milliseconds.
  graceMs: number;
}

export interface FeeLevel {
  /// Charged on a Zcash deposit: its note is what arrived less this.
  entryBps: number;
  /// Taken from an exit's ZEC value before it is paid on Zcash.
  exitBps: number;
}

export interface FeeLevelRecord extends FeeLevel {
  /// When this level took effect (ms). It lasts until the next record's.
  fromMs: number;
}

export function validateFeePolicy(policy: FeePolicy): void {
  for (const key of ["baseFeeBps", "maxAdjustBps", "stepBps", "minFeeBps"] as const) {
    if (!Number.isInteger(policy[key])) throw new Error(`${key} must be a whole number of basis points`);
  }
  if (policy.stepBps <= 0) throw new Error("stepBps must be positive");
  if (policy.maxAdjustBps < 0) throw new Error("maxAdjustBps can't be negative");
  if (policy.minFeeBps > policy.baseFeeBps) throw new Error("minFeeBps can't be above baseFeeBps");
  if (policy.minFeeBps <= -10_000) throw new Error("minFeeBps must be above -10000 (a rebate of the whole amount)");
  if (policy.baseFeeBps + policy.maxAdjustBps >= 10_000) throw new Error("baseFeeBps + maxAdjustBps must be below 10000");
  if (!(policy.targetSolanaShare > 0 && policy.targetSolanaShare < 1)) throw new Error("targetSolanaShare must be between 0 and 1");
  if (!(policy.graceMs >= 0)) throw new Error("graceMs can't be negative");
}

/// The fee level for the current free stock on each side.
export function feeLevel(solanaFreeZat: bigint, zcashFreeZat: bigint, policy: FeePolicy): FeeLevel {
  const total = solanaFreeZat + zcashFreeZat;
  // How short the Solana side is: 1 with nothing there, -1 with everything there, 0 at the target.
  let shortage = 0;
  if (total > 0n) {
    const share = Number((solanaFreeZat * 1_000_000n) / total) / 1_000_000;
    const target = policy.targetSolanaShare;
    shortage = share < target ? (target - share) / target : -(share - target) / (1 - target);
  }
  // `|| 0` turns a rounded -0 into 0.
  const adjust = Math.round((shortage * policy.maxAdjustBps) / policy.stepBps) * policy.stepBps || 0;
  const clamp = (fee: number) => Math.max(policy.minFeeBps, Math.min(policy.baseFeeBps + policy.maxAdjustBps, fee));
  return { entryBps: clamp(policy.baseFeeBps + adjust), exitBps: clamp(policy.baseFeeBps - adjust) };
}

/// Levels in effect at any moment from `fromMs` to `toMs`, in order.
export function levelsInEffect(history: FeeLevelRecord[], fromMs: number, toMs: number): FeeLevelRecord[] {
  return history.filter((record, i) => {
    const next = history[i + 1];
    return (i === 0 || record.fromMs <= toMs) && (next === undefined || next.fromMs > fromMs);
  });
}

export function entryFeesFor(history: FeeLevelRecord[], firstSeenMs: number, graceMs: number): number[] {
  const levels = levelsInEffect(history, firstSeenMs - graceMs, firstSeenMs);
  if (levels.length === 0) throw new Error("no fee level recorded");
  return [...new Set(levels.map((level) => level.entryBps))];
}

/// The fee an exit pays: the lowest in effect from `graceMs` before it was requested until now.
export function exitFeeFor(history: FeeLevelRecord[], requestedAtMs: number, nowMs: number, graceMs: number): number {
  const levels = levelsInEffect(history, requestedAtMs - graceMs, nowMs);
  if (levels.length === 0) throw new Error("no fee level recorded");
  return Math.min(...levels.map((level) => level.exitBps));
}

/// The note a Zcash deposit funds: what arrived, less the entry fee rounded down.
export function noteAfterEntryFee(receivedZat: bigint, entryBps: number): bigint {
  return receivedZat - (receivedZat * BigInt(Math.max(0, entryBps))) / 10_000n;
}
