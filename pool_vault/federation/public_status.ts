import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { FeeLevel } from "./fees";

export const PUBLIC_STATUS_VERSION = 3;

/// One liquidity pool, as the federation last read it.
export interface MarketSnapshot {
  /// "Orca" or "Meteora" — the venue's own name, for the UI.
  venue: string;
  /// The pool account, base58. Anyone can check it.
  address: string;
  base: MarketSide;
  quote: MarketSide;
  /// Quote per unit of base, as a decimal string (e.g. ZEC/USDC → USDC per ZEC).
  price: string;
  /// The pool's swap fee in basis points.
  feeBps: number;
  /// What the pool holds of each side, in base units.
  baseReserve: string | null;
  quoteReserve: string | null;
}

export interface MarketSide {
  symbol: string;
  mint: string;
  decimals: number;
}

export interface FederationPublicStatus {
  version: number;
  /// When the federation built this, unix seconds.
  updatedAt: number;
  zcashBridge?: boolean;
  /// The federation's unified address. Every deposit goes here, with its memo.
  zcashDepositAddress: string;
  /// Confirmations a deposit needs before it can be funded.
  minConfirmations: number;
  /// The block spacing those confirmations are counted in, seconds: 75, or 25 once NU7 is active.
  blockSeconds: number;
  /// How long a superseded entry fee is still accepted, in seconds.
  feeGraceSeconds: number;
  entry: {
    /// The current entry fee: a deposit's note is what arrived less this.
    feeBps: number;
  };
  exit: {
    /// The current exit fee.
    feeBps: number;
  };
  stock: {
    /// Zolana ZEC in the operator's wallet, exactly: it is public on-chain.
    solanaZat: string;
    zcashAtLeastZat: string;
  };
  /// The pools this system swaps and rebalances through.
  markets?: MarketSnapshot[];
}

export function buildPublicStatus(input: {
  nowSeconds: number;
  zcashDepositAddress: string;
  minConfirmations: number;
  blockSeconds: number;
  feeGraceMs: number;
  level: FeeLevel;
  solanaBalanceZat: bigint;
  zcashStockZat: bigint;
  zcashBucketZat: bigint;
  zcashCeilingZat: bigint;
  markets?: MarketSnapshot[];
}): FederationPublicStatus {
  if (input.zcashBucketZat <= 0n) throw new Error("the Zcash stock bucket must be positive");
  const capped = input.zcashStockZat < input.zcashCeilingZat ? input.zcashStockZat : input.zcashCeilingZat;
  return {
    version: PUBLIC_STATUS_VERSION,
    updatedAt: input.nowSeconds,
    zcashDepositAddress: input.zcashDepositAddress,
    minConfirmations: input.minConfirmations,
    blockSeconds: input.blockSeconds,
    feeGraceSeconds: Math.floor(input.feeGraceMs / 1000),
    entry: { feeBps: input.level.entryBps },
    exit: { feeBps: input.level.exitBps },
    stock: {
      solanaZat: input.solanaBalanceZat.toString(),
      zcashAtLeastZat: ((capped / input.zcashBucketZat) * input.zcashBucketZat).toString(),
    },
    ...(input.markets && input.markets.length > 0 ? { markets: input.markets } : {}),
  };
}

export function buildPublicStatusWithoutZcash(input: { nowSeconds: number; markets?: MarketSnapshot[] }): FederationPublicStatus {
  return {
    version: PUBLIC_STATUS_VERSION,
    updatedAt: input.nowSeconds,
    zcashBridge: false,
    zcashDepositAddress: "",
    minConfirmations: 0,
    blockSeconds: 0,
    feeGraceSeconds: 0,
    entry: { feeBps: 0 },
    exit: { feeBps: 0 },
    stock: { solanaZat: "0", zcashAtLeastZat: "0" },
    ...(input.markets && input.markets.length > 0 ? { markets: input.markets } : {}),
  };
}

/// Writes atomically (tmp + rename), so a reader never sees half a file.
export function writePublicStatus(path: string, status: FederationPublicStatus): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(status, null, 2));
  renameSync(tmp, path);
}

export function readPublicStatus(
  path: string,
  { maxAgeSeconds, nowSeconds }: { maxAgeSeconds: number; nowSeconds: number }
): FederationPublicStatus | null {
  if (!existsSync(path)) return null;
  let status: any;
  try {
    status = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (status?.version !== PUBLIC_STATUS_VERSION || typeof status.updatedAt !== "number") return null;
  if (nowSeconds - status.updatedAt > maxAgeSeconds) return null;
  return status as FederationPublicStatus;
}
