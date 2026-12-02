// Which notes a vault conversion spends, for an amount that needn't be a sum of whole notes.

import { LiquidityVaultView, VAULT_RATE_SCALE, vaultRate } from "../api/chain";

/// What `amount` converts to at `rate` — the program's own arithmetic.
export const convertAt = (amount: bigint, rate: bigint): bigint => (amount * rate) / VAULT_RATE_SCALE;

export const inputFor = (wanted: bigint, rate: bigint): bigint =>
  wanted <= 0n ? 0n : (wanted * VAULT_RATE_SCALE + rate - 1n) / rate;

export interface ConversionStep {
  spend: number[];
  /// Input units wanted out of the spent note. Absent: all of it.
  take?: bigint;
}

export function planConversion(notes: { leafIndex: number; amount: bigint }[], target: bigint): ConversionStep[] | null {
  const pool = notes.filter((note) => note.amount > 0n).sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
  if (target <= 0n || pool.reduce((sum, note) => sum + note.amount, 0n) < target) return null;
  const steps: ConversionStep[] = [];
  let remaining = target;
  while (remaining > 0n) {
    // An exact note or pair ends it without a split.
    const single = pool.find((note) => note.amount === remaining);
    if (single) {
      steps.push({ spend: [single.leafIndex] });
      return steps;
    }
    const pair = pairSumming(pool, remaining);
    if (pair) {
      steps.push({ spend: pair.map((note) => note.leafIndex) });
      return steps;
    }
    // The smallest note that covers what's left: split it, and stop.
    const covering = [...pool].reverse().find((note) => note.amount > remaining);
    if (covering) {
      steps.push({ spend: [covering.leafIndex], take: remaining });
      return steps;
    }
    const both = pool.length > 1 && pool[0].amount + pool[1].amount <= remaining;
    const whole = pool.splice(0, both ? 2 : 1);
    steps.push({ spend: whole.map((note) => note.leafIndex) });
    remaining -= whole.reduce((sum, note) => sum + note.amount, 0n);
  }
  return steps;
}

function pairSumming<T extends { amount: bigint }>(pool: T[], target: bigint): [T, T] | null {
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      if (pool[i].amount + pool[j].amount === target) return [pool[i], pool[j]];
    }
  }
  return null;
}

export interface Returning {
  vaultId: number;
  direction: "allocate" | "redeem";
  /// The note's type and amount: shares after an allocation, value after a redemption.
  type: number;
  amount: bigint;
  /// Only a note newer than this leaf can be it — one this operation made.
  newerThan: number;
}

export function settledHoldings(
  notes: { leafIndex: number; type: number; amount: string; spent?: boolean }[],
  returning: Returning | null,
  vault: LiquidityVaultView | null
): { skip: Set<number>; balanceExtra: bigint; sharesExtra: bigint } {
  const none = { skip: new Set<number>(), balanceExtra: 0n, sharesExtra: 0n };
  if (!returning || !vault) return none;
  const note = notes.find(
    (n) => !n.spent && n.type === returning.type && n.leafIndex > returning.newerThan && BigInt(n.amount) === returning.amount
  );
  // Not scanned yet, or already gone back: the notes are right as they are.
  if (!note) return none;
  const back = returning.direction === "allocate" ? "redeem" : "allocate";
  if (back === "redeem" && vault.totalShares === 0n) return none;
  const worth = convertAt(returning.amount, vaultRate(vault, back));
  return {
    skip: new Set([note.leafIndex]),
    balanceExtra: back === "redeem" ? worth : 0n,
    sharesExtra: back === "allocate" ? worth : 0n,
  };
}
