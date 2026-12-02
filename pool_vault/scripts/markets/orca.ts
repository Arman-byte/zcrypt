import { Connection, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import Decimal from "decimal.js";
import { Percentage, TransactionBuilder } from "@orca-so/common-sdk";
import {
  IGNORE_CACHE,
  IncreaseLiquidityQuote,
  PDAUtil,
  PriceMath,
  TickUtil,
  TokenExtensionUtil,
  Whirlpool,
  WhirlpoolContext,
  buildWhirlpoolClient,
  increaseLiquidityQuoteByInputTokenUsingPriceDeviation,
  SwapQuote,
  swapQuoteByInputToken,
  swapQuoteByOutputToken,
} from "@orca-so/whirlpools-sdk";
import { SigningWallet } from "./send";

const DEFAULT_SLIPPAGE = Percentage.fromFraction(1, 100);
const SOL_RESERVE_LAMPORTS = 20_000_000n;

export interface OrcaMarket {
  ctx: WhirlpoolContext;
  pool: Whirlpool;
}

export async function loadOrcaMarket(connection: Connection, wallet: SigningWallet, address: PublicKey): Promise<OrcaMarket> {
  const ctx = WhirlpoolContext.from(connection, wallet as any);
  return { ctx, pool: await buildWhirlpoolClient(ctx).getPool(address, IGNORE_CACHE) };
}

export async function quoteOrcaSwap(
  { ctx, pool }: OrcaMarket,
  mint: PublicKey,
  amount: bigint,
  exactOutput: boolean,
  slippage = DEFAULT_SLIPPAGE
): Promise<SwapQuote> {
  await pool.refreshData();
  const quoteBy = exactOutput ? swapQuoteByOutputToken : swapQuoteByInputToken;
  return quoteBy(pool, mint, new BN(amount.toString()), slippage, ctx.program.programId, ctx.fetcher, IGNORE_CACHE);
}

/// Swaps exactly `amount` base units of `inputMint` for the pool's other token.
export async function orcaSwap(
  market: OrcaMarket,
  inputMint: PublicKey,
  amount: bigint,
  slippage = DEFAULT_SLIPPAGE
): Promise<TransactionBuilder> {
  return market.pool.swap(await quoteOrcaSwap(market, inputMint, amount, false, slippage));
}

async function spendable(connection: Connection, owner: PublicKey, mint: PublicKey): Promise<bigint> {
  if (mint.equals(NATIVE_MINT)) {
    const lamports = BigInt(await connection.getBalance(owner));
    return lamports > SOL_RESERVE_LAMPORTS ? lamports - SOL_RESERVE_LAMPORTS : 0n;
  }
  try {
    return (await getAccount(connection, getAssociatedTokenAddressSync(mint, owner, true))).amount;
  } catch {
    return 0n;
  }
}

export interface OpenedOrcaPosition {
  positionMint: PublicKey;
  positionAddress: PublicKey;
  tickLower: number;
  tickUpper: number;
  tx: TransactionBuilder;
}

export async function openOrcaPosition(
  { ctx, pool }: OrcaMarket,
  options: {
    inputMint: PublicKey;
    amount: bigint;
    spacingsEachSide: number;
    /// Explicit bounds, as prices — what the venues' own forms take.
    bounds?: { lower: Decimal; upper: Decimal };
    slippage?: Percentage;
  }
): Promise<OpenedOrcaPosition> {
  await pool.refreshData();
  const { tickCurrentIndex, tickSpacing } = pool.getData();
  const initializable = (price: Decimal) =>
    PriceMath.priceToInitializableTickIndex(price, pool.getTokenAInfo().decimals, pool.getTokenBInfo().decimals, tickSpacing);
  const tickLower = options.bounds
    ? initializable(options.bounds.lower)
    : TickUtil.getInitializableTickIndex(tickCurrentIndex - options.spacingsEachSide * tickSpacing, tickSpacing);
  const tickUpper = options.bounds
    ? initializable(options.bounds.upper)
    : TickUtil.getInitializableTickIndex(tickCurrentIndex + options.spacingsEachSide * tickSpacing, tickSpacing);
  if (tickLower >= tickUpper) throw new Error("the minimum price must be below the maximum");
  const tokenA = pool.getTokenAInfo();
  const tokenB = pool.getTokenBInfo();
  const inputDecimals = tokenA.mint.equals(options.inputMint) ? tokenA.decimals : tokenB.decimals;
  const extensions = await TokenExtensionUtil.buildTokenExtensionContext(ctx.fetcher, pool.getData());
  const owner = ctx.wallet.publicKey;
  const [availableA, availableB] = await Promise.all([
    spendable(ctx.connection, owner, tokenA.mint),
    spendable(ctx.connection, owner, tokenB.mint),
  ]);

  const quoteFor = (amount: bigint): IncreaseLiquidityQuote =>
    increaseLiquidityQuoteByInputTokenUsingPriceDeviation(
      options.inputMint,
      new Decimal(amount.toString()).div(new Decimal(10).pow(inputDecimals)),
      tickLower,
      tickUpper,
      options.slippage ?? DEFAULT_SLIPPAGE,
      pool,
      extensions
    );
  const fits = (quote: IncreaseLiquidityQuote) =>
    BigInt(quote.tokenMaxA.toString()) <= availableA && BigInt(quote.tokenMaxB.toString()) <= availableB;

  let amount = options.amount;
  let quote = quoteFor(amount);
  for (let attempt = 0; !fits(quote) && attempt < 8; attempt++) {
    const ratio = Math.min(
      Number(availableA) / Math.max(1, Number(quote.tokenMaxA.toString())),
      Number(availableB) / Math.max(1, Number(quote.tokenMaxB.toString()))
    );
    amount = BigInt(Math.floor(Number(amount) * Math.min(ratio, 1) * 0.98));
    quote = quoteFor(amount);
  }
  if (!fits(quote) || quote.liquidityAmount.isZero()) {
    throw new Error("the wallet can't fund a position of any useful size in this range");
  }

  const { positionMint, tx } = await pool.openPosition(tickLower, tickUpper, quote as never);
  const positionAddress = PDAUtil.getPosition(ctx.program.programId, positionMint).publicKey;
  return { positionMint, positionAddress, tickLower, tickUpper, tx };
}

/// Settles the position's fees on-chain and pays them to the wallet.
export async function collectOrcaFees({ ctx }: OrcaMarket, positionAddress: PublicKey): Promise<TransactionBuilder> {
  const position = await buildWhirlpoolClient(ctx).getPosition(positionAddress, IGNORE_CACHE);
  return position.collectFees(true);
}

export async function closeOrcaPosition(
  { pool }: OrcaMarket,
  positionAddress: PublicKey,
  slippage = DEFAULT_SLIPPAGE
): Promise<TransactionBuilder[]> {
  const usePriceSlippage = true;
  return pool.closePosition(positionAddress, slippage, undefined, undefined, undefined, usePriceSlippage);
}
