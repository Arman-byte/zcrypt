import { UsdPrice, maxUsdcIn } from "./prices";

export const MIN_SECONDS_BETWEEN_TRADES = 120;

export interface BufferPolicy {
  /// Buy when the operator's Zolana ZEC balance falls below this...
  solanaLowZat: bigint;
  /// ...back up to this.
  solanaTargetZat: bigint;
  /// The largest single buy.
  maxTradeZat: bigint;
  /// The smallest buy worth a transaction; a smaller need waits.
  minTradeZat: bigint;
  /// No new buy within this many seconds of the last one starting.
  minSecondsBetweenTrades: number;
}

export function validateBufferPolicy(policy: BufferPolicy): void {
  if (policy.solanaLowZat <= 0n) throw new Error("solanaLowZat must be positive");
  if (policy.solanaTargetZat < policy.solanaLowZat) throw new Error("solanaTargetZat can't be below solanaLowZat");
  if (policy.minTradeZat <= 0n || policy.maxTradeZat < policy.minTradeZat) {
    throw new Error("trade sizes must satisfy 0 < minTradeZat <= maxTradeZat");
  }
  if (!(policy.minSecondsBetweenTrades >= MIN_SECONDS_BETWEEN_TRADES)) {
    throw new Error(`minSecondsBetweenTrades must be at least ${MIN_SECONDS_BETWEEN_TRADES}`);
  }
}

export type BufferDecision =
  | { action: "none" }
  | { action: "wait"; reason: string }
  | { action: "buy"; zat: bigint; maxUsdcIn: bigint };

export function planBufferBuy(input: {
  solanaBalanceZat: bigint;
  /// USDC the buffer may spend: the wallet's balance less exits' USDC not yet swapped.
  usdcAvailable: bigint;
  prices: { zec: UsdPrice; usdc: UsdPrice };
  maxPriceDeviationBps: number;
  policy: BufferPolicy;
  nowSeconds: number;
  lastTradeStartedAtSeconds?: number;
}): BufferDecision {
  const { policy } = input;
  if (input.solanaBalanceZat >= policy.solanaLowZat) return { action: "none" };
  if (input.lastTradeStartedAtSeconds !== undefined) {
    const since = input.nowSeconds - input.lastTradeStartedAtSeconds;
    if (since < policy.minSecondsBetweenTrades) return { action: "wait", reason: `the last buy started ${since}s ago` };
  }

  const worstCost = (zat: bigint) => maxUsdcIn(zat, input.prices, input.maxPriceDeviationBps);
  let zat = policy.solanaTargetZat - input.solanaBalanceZat;
  if (zat > policy.maxTradeZat) zat = policy.maxTradeZat;
  if (input.usdcAvailable > 0n && worstCost(zat) > input.usdcAvailable) {
    // Only as much as the buffer can pay at the worst price allowed.
    zat = (input.usdcAvailable * 100_000_000n) / worstCost(100_000_000n);
    while (zat > 0n && worstCost(zat) > input.usdcAvailable) zat -= zat / 1_000n + 1n;
  }
  if (input.usdcAvailable <= 0n || zat < policy.minTradeZat) {
    return { action: "wait", reason: `the USDC buffer (${input.usdcAvailable} base units) can't cover a minimum buy` };
  }
  return { action: "buy", zat, maxUsdcIn: worstCost(zat) };
}
