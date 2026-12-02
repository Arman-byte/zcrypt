import { Connection, PublicKey } from "@solana/web3.js";

/// The SDK itself, for reading positions back — no wallet involved.
const orcaSdk = () => import("@orca-so/whirlpools-sdk");

/// One open position.
export interface HeldPosition {
  /// The position account.
  address: string;
  /// The pool it is in, so the app can name the pair.
  pool: string;
  venue: "Orca" | "Meteora";
  liquidity: string;
  /// What the position currently holds of each side, when the venue says.
  heldA?: string;
  heldB?: string;
  /// Fees waiting to be paid out, in each side's base units.
  owedA: string;
  owedB: string;
  /// The range, as quote per base — what the venue shows as min and max price.
  priceLower: string | null;
  priceUpper: string | null;
  /// Where the pool is trading now, same units.
  priceCurrent: string | null;
  /// Whether the price is inside the range, i.e. whether this is earning.
  inRange: boolean | null;
}

/// Each pool's decimals, so ticks can be turned into prices.
export type PoolDecimals = Record<string, { a: number; b: number }>;

/// The Orca positions at `candidates`, described the way a position card shows them.
export async function readOrcaPositions(
  connection: Connection,
  candidates: PublicKey[],
  decimals: PoolDecimals = {}
): Promise<HeldPosition[]> {
  const { ParsablePosition, ParsableWhirlpool, PoolUtil, PriceMath } = await orcaSdk();
  if (candidates.length === 0) return [];

  const infos = await connection.getMultipleAccountsInfo(candidates);
  const parsed = candidates
    .map((address, index) => {
      const info = infos[index];
      // Parsed with the SDK's own parser: a position's layout is not something to re-derive by hand here.
      const position = info ? ParsablePosition.parse(address, info) : null;
      return position ? { address, position } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (parsed.length === 0) return [];

  // The pools the positions are in, for where each one is trading now.
  const pools = [...new Set(parsed.map(({ position }) => position.whirlpool.toBase58()))];
  const poolInfos = await connection.getMultipleAccountsInfo(pools.map((pool) => new PublicKey(pool)));
  const currentTick = new Map<string, number>();
  const currentSqrt = new Map<string, InstanceType<typeof import("bn.js")>>();
  pools.forEach((pool, index) => {
    const info = poolInfos[index];
    const whirlpool = info ? ParsableWhirlpool.parse(new PublicKey(pool), info) : null;
    if (!whirlpool) return;
    currentTick.set(pool, whirlpool.tickCurrentIndex);
    currentSqrt.set(pool, whirlpool.sqrtPrice as never);
  });

  return parsed.map(({ address, position }) => {
    const pool = position.whirlpool.toBase58();
    const places = decimals[pool];
    const tick = currentTick.get(pool);
    const price = (index: number) =>
      places ? PriceMath.tickIndexToPrice(index, places.a, places.b).toString() : null;
    const sqrt = currentSqrt.get(pool);
    let held: { tokenA: string; tokenB: string } | null = null;
    if (sqrt) {
      const amounts = PoolUtil.getTokenAmountsFromLiquidity(
        position.liquidity as never,
        sqrt as never,
        PriceMath.tickIndexToSqrtPriceX64(position.tickLowerIndex),
        PriceMath.tickIndexToSqrtPriceX64(position.tickUpperIndex),
        false
      );
      held = { tokenA: amounts.tokenA.toString(), tokenB: amounts.tokenB.toString() };
    }
    return {
      ...(held ? { heldA: held.tokenA, heldB: held.tokenB } : {}),
      address: address.toBase58(),
      pool,
      venue: "Orca" as const,
      liquidity: position.liquidity.toString(),
      owedA: position.feeOwedA.toString(),
      owedB: position.feeOwedB.toString(),
      priceLower: price(position.tickLowerIndex),
      priceUpper: price(position.tickUpperIndex),
      priceCurrent: tick === undefined ? null : price(tick),
      inRange: tick === undefined ? null : tick >= position.tickLowerIndex && tick < position.tickUpperIndex,
    };
  });
}

export async function rangePrices(
  connection: Connection,
  pool: PublicKey,
  ticks: { lower: number; upper: number },
  places: { a: number; b: number }
): Promise<{ lower: string; upper: string; current: string; inRange: boolean } | null> {
  const { ParsableWhirlpool, PriceMath } = await orcaSdk();
  const info = await connection.getAccountInfo(pool);
  const whirlpool = info ? ParsableWhirlpool.parse(pool, info) : null;
  if (!whirlpool) return null;
  const price = (index: number) => PriceMath.tickIndexToPrice(index, places.a, places.b).toString();
  const now = whirlpool.tickCurrentIndex;
  return {
    lower: price(ticks.lower),
    upper: price(ticks.upper),
    current: PriceMath.sqrtPriceX64ToPrice(whirlpool.sqrtPrice, places.a, places.b).toString(),
    inRange: now >= ticks.lower && now < ticks.upper,
  };
}
