// Reading the liquidity pools this system stands on, for the app to show.

import { Connection, PublicKey } from "@solana/web3.js";
import { AccountLayout } from "@solana/spl-token";
import type { MarketSnapshot, MarketSide } from "./public_status";
import { MARKETS, MINTS } from "../scripts/markets/addresses";

/// The tokens these pools trade, by mint.
const TOKENS: { mint: PublicKey; side: MarketSide }[] = [
  { mint: MINTS.zec, side: { symbol: "ZEC", mint: MINTS.zec.toBase58(), decimals: 8 } },
  { mint: MINTS.usdc, side: { symbol: "USDC", mint: MINTS.usdc.toBase58(), decimals: 6 } },
  { mint: MINTS.wsol, side: { symbol: "SOL", mint: MINTS.wsol.toBase58(), decimals: 9 } },
];

const sideOf = (mint: PublicKey): MarketSide => {
  const known = TOKENS.find((token) => token.mint.equals(mint));
  if (!known) throw new Error(`no symbol for mint ${mint.toBase58()}`);
  return known.side;
};

const POOLS: { venue: string; address: PublicKey; kind: "orca" | "meteora" }[] = [
  { venue: "Orca", address: MARKETS.orca.zecUsdc, kind: "orca" },
  { venue: "Orca", address: MARKETS.orca.zecSol, kind: "orca" },
  { venue: "Orca", address: MARKETS.orca.solUsdc, kind: "orca" },
];

/// Reads every pool, skipping any that can't be read.
export async function readMarketSnapshots(
  connection: Connection,
  log?: (message: string) => void
): Promise<MarketSnapshot[]> {
  const read = await Promise.all(
    POOLS.map(async (pool) => {
      try {
        return pool.kind === "orca"
          ? await readOrcaPool(connection, pool.venue, pool.address)
          : await readMeteoraPool(connection, pool.venue, pool.address);
      } catch (err) {
        log?.(`markets: ${pool.venue} ${pool.address.toBase58()} could not be read (${message(err)})`);
        return null;
      }
    })
  );
  return read.filter((snapshot): snapshot is MarketSnapshot => snapshot !== null);
}

/// A snapshot every `refreshMs`, shared by every caller.
export function cachedMarketSnapshots(
  connection: Connection,
  options: { refreshMs?: number; log?: (message: string) => void } = {}
): () => Promise<MarketSnapshot[]> {
  const refreshMs = options.refreshMs ?? 60_000;
  let held: { at: number; snapshots: MarketSnapshot[] } | null = null;
  let inFlight: Promise<MarketSnapshot[]> | null = null;
  return async () => {
    if (held && Date.now() - held.at < refreshMs) return held.snapshots;
    inFlight ??= readMarketSnapshots(connection, options.log)
      .then((snapshots) => {
        if (snapshots.length > 0) held = { at: Date.now(), snapshots };
        return held?.snapshots ?? [];
      })
      .finally(() => (inFlight = null));
    return inFlight;
  };
}

/// An Orca whirlpool: price from `sqrtPrice`, depth from the two vaults.
async function readOrcaPool(connection: Connection, venue: string, address: PublicKey): Promise<MarketSnapshot> {
  const { buildWhirlpoolClient, WhirlpoolContext, IGNORE_CACHE } = await import("@orca-so/whirlpools-sdk");
  // Read-only: the context wants a wallet, and none of these calls signs.
  const ctx = WhirlpoolContext.from(connection, readOnlyWallet() as never, undefined, undefined, undefined, ORCA_PROGRAM_ID);
  const pool = await buildWhirlpoolClient(ctx).getPool(address, IGNORE_CACHE);
  const data = pool.getData();
  const base = sideOf(data.tokenMintA);
  const quote = sideOf(data.tokenMintB);

  // Whirlpool `sqrtPrice` is Q64.64 of sqrt(B per A) in base units.
  const sqrt = BigInt(data.sqrtPrice.toString());
  const price = scaledDecimal((sqrt * sqrt * 10n ** BigInt(PRICE_DIGITS + base.decimals)) >> 128n, quote.decimals);

  const reserves = await vaultBalances(connection, [data.tokenVaultA, data.tokenVaultB]);
  return {
    venue,
    address: address.toBase58(),
    base,
    quote,
    price,
    feeBps: Math.round(data.feeRate / 100),
    baseReserve: reserves[0],
    quoteReserve: reserves[1],
  };
}

/// A Meteora DLMM pair: price from the active bin, depth from its reserves.
async function readMeteoraPool(connection: Connection, venue: string, address: PublicKey): Promise<MarketSnapshot> {
  const DLMM = (await import("@meteora-ag/dlmm")).default;
  const pool = await DLMM.create(connection, address);
  const base = sideOf(pool.tokenX.publicKey);
  const quote = sideOf(pool.tokenY.publicKey);
  const activeBin = await pool.getActiveBin();

  const price = typeof activeBin.pricePerToken === "string" ? activeBin.pricePerToken : String(activeBin.pricePerToken);

  const reserves = await vaultBalances(connection, [pool.lbPair.reserveX, pool.lbPair.reserveY]);
  return {
    venue,
    address: address.toBase58(),
    base,
    quote,
    price: roundDecimal(price, PRICE_DIGITS),
    feeBps: Math.round(Number(pool.getFeeInfo().baseFeeRatePercentage.toString()) * 100),
    baseReserve: reserves[0],
    quoteReserve: reserves[1],
  };
}

/// Orca's mainnet program.
const ORCA_PROGRAM_ID = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");

/// How many digits after the point a price carries.
const PRICE_DIGITS = 8;

/// Token balances of these vaults, or null for any that can't be read.
async function vaultBalances(connection: Connection, vaults: PublicKey[]): Promise<(string | null)[]> {
  const infos = await connection.getMultipleAccountsInfo(vaults);
  return infos.map((info) => {
    if (!info) return null;
    try {
      return AccountLayout.decode(info.data).amount.toString();
    } catch {
      return null;
    }
  });
}

function scaledDecimal(value: bigint, shift: number): string {
  const digits = PRICE_DIGITS + shift;
  const text = value.toString().padStart(digits + 1, "0");
  const whole = text.slice(0, text.length - digits);
  const fraction = text.slice(text.length - digits).slice(0, PRICE_DIGITS);
  return trimDecimal(`${whole}.${fraction}`);
}

/// Drops trailing zeros, and the point with them.
function trimDecimal(value: string): string {
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

/// Cuts a decimal string to `digits` places.
function roundDecimal(value: string, digits: number): string {
  const point = value.indexOf(".");
  return trimDecimal(point === -1 ? value : value.slice(0, point + 1 + digits));
}

/// The SDKs want a wallet even to read.
function readOnlyWallet() {
  const refuse = () => {
    throw new Error("this market reader has no key and signs nothing");
  };
  return { publicKey: PublicKey.default, signTransaction: refuse, signAllTransactions: refuse };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
