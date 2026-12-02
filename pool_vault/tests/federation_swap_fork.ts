import * as anchor from "@coral-xyz/anchor";
import { randomBytes } from "crypto";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { assert } from "chai";
import { PythPushPriceFeed, maxUsdcIn, maxZecIn, minZecOut } from "../federation/prices";
import { SwapNotSentError } from "../federation/service";
import { AnchorSolanaActions } from "../federation/solana";
import { MARKETS, MINTS } from "../scripts/markets/addresses";
import { loadOrcaMarket, orcaSwap } from "../scripts/markets/orca";
import { sendBuilderAsWallet } from "../scripts/markets/send";

/// The oracle bound these trades must fill within, as `run.ts` defaults it.
const DEVIATION_BPS = 300;

describe("federation trades on real Orca pools, bounded by Pyth prices (mainnet clones)", () => {
  const connection = anchor.AnchorProvider.env().connection;
  const operator = Keypair.generate();
  const operatorWallet = new anchor.Wallet(operator);
  const priceFeed = new PythPushPriceFeed(connection, { maxAgeSeconds: 24 * 60 * 60, maxConfidenceBps: 100 });
  const actions = (swapPools?: { zecSol: PublicKey; zecUsdc: PublicKey }) =>
    AnchorSolanaActions.create({
      connection,
      wallet: operator,
      // Exits aren't read here, so no real viewing key is needed.
      complianceKeyRaw: randomBytes(32),
      zecMint: MINTS.zec,
      usdcMint: MINTS.usdc,
      swapSlippageBps: 50,
      swapPools,
    });

  async function tokenBalance(mint: PublicKey): Promise<bigint> {
    try {
      return (await getAccount(connection, getAssociatedTokenAddressSync(mint, operator.publicKey))).amount;
    } catch {
      return 0n;
    }
  }

  /// USDC for the operator, bought on the real SOL/USDC pool.
  async function buyUsdcWithSol(lamports: number): Promise<bigint> {
    const market = await loadOrcaMarket(connection, operatorWallet, MARKETS.orca.solUsdc);
    await sendBuilderAsWallet(connection, operatorWallet, await orcaSwap(market, MINTS.wsol, BigInt(lamports)));
    return tokenBalance(MINTS.usdc);
  }

  async function oraclePrices() {
    const [zec, sol, usdc] = await Promise.all([priceFeed.usdPrice("ZEC"), priceFeed.usdPrice("SOL"), priceFeed.usdPrice("USDC")]);
    return { zec, sol, usdc };
  }

  /// How far below (positive) or above the oracle's fair amount a fill came, in bps.
  const shortfallBps = (actual: bigint, fair: bigint) => Number(((fair - actual) * 10_000n) / fair);

  before(async () => {
    const signature = await connection.requestAirdrop(operator.publicKey, 20 * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(signature, "confirmed");
  });

  it("reads ZEC, SOL and USDC prices from Pyth's push-feed accounts", async () => {
    const { zec, sol, usdc } = await oraclePrices();
    assert.isAbove(zec.price, 50);
    assert.isBelow(zec.price, 50_000);
    assert.isAbove(sol.price, 5);
    assert.isBelow(sol.price, 5_000);
    assert.closeTo(usdc.price, 1, 0.02);
    console.log(`      Pyth: ZEC $${zec.price.toFixed(2)}, SOL $${sol.price.toFixed(2)}, USDC $${usdc.price.toFixed(4)}`);
  });

  it("swaps an exit's SOL, then an exit's USDC, for Zolana ZEC within the oracle bound, reporting exactly what arrived", async () => {
    const federation = actions();
    const prices = await oraclePrices();
    assert.equal(await federation.zecBalance(), 0n, "an operator with no ZEC account reads as an empty stock");

    const solIn = BigInt(LAMPORTS_PER_SOL / 2);
    const solBound = minZecOut("SOL", solIn, { asset: prices.sol, zec: prices.zec }, DEVIATION_BPS);
    const fromSol = await federation.swapToZec("SOL", solIn, solBound);
    assert.isAtLeast(Number(fromSol.receivedZat), Number(solBound));
    assert.equal(await federation.zecBalance(), fromSol.receivedZat, "the transaction's token balances match the wallet's");

    const usdcIn = await buyUsdcWithSol(LAMPORTS_PER_SOL);
    const usdcBound = minZecOut("USDC", usdcIn, { asset: prices.usdc, zec: prices.zec }, DEVIATION_BPS);
    const zecBefore = await federation.zecBalance();
    const fromUsdc = await federation.swapToZec("USDC", usdcIn, usdcBound);
    assert.isAtLeast(Number(fromUsdc.receivedZat), Number(usdcBound));
    assert.equal(await federation.zecBalance(), zecBefore + fromUsdc.receivedZat);
    assert.equal(await tokenBalance(MINTS.usdc), 0n, "exactly the exit's USDC went in");

    const solFair = minZecOut("SOL", solIn, { asset: prices.sol, zec: prices.zec }, 0);
    const usdcFair = minZecOut("USDC", usdcIn, { asset: prices.usdc, zec: prices.zec }, 0);
    console.log(
      `      0.5 SOL → ${fromSol.receivedZat} zat (${shortfallBps(fromSol.receivedZat, solFair)} bps under Pyth); ` +
        `${usdcIn} USDC base units → ${fromUsdc.receivedZat} zat (${shortfallBps(fromUsdc.receivedZat, usdcFair)} bps under Pyth)`
    );
  });

  it("buys an exact amount of Zolana ZEC with USDC for the buffer, paying no more than the oracle bound", async () => {
    const federation = actions();
    const prices = await oraclePrices();
    await buyUsdcWithSol(2 * LAMPORTS_PER_SOL);
    const usdcBefore = await federation.usdcBalance();
    const zecBefore = await federation.zecBalance();

    const zat = 5_000_000n;
    const bound = maxUsdcIn(zat, { usdc: prices.usdc, zec: prices.zec }, DEVIATION_BPS);
    const bought = await federation.buyZecWithUsdc(zat, bound);

    assert.equal(bought.receivedZat, zat, "an exact-output buy delivers exactly what was asked");
    assert.isAtMost(Number(bought.spentUsdc), Number(bound));
    assert.equal(await federation.usdcBalance(), usdcBefore - bought.spentUsdc);
    assert.equal(await federation.zecBalance(), zecBefore + zat);

    const fair = maxUsdcIn(zat, { usdc: prices.usdc, zec: prices.zec }, 0);
    console.log(`      bought ${zat} zat for ${bought.spentUsdc} USDC base units (${-shortfallBps(bought.spentUsdc, fair)} bps over Pyth)`);
  });

  it("refuses trades whose worst case breaks the oracle bound, or a pool that doesn't pair with Zolana ZEC, before sending anything", async () => {
    const federation = actions();
    const prices = await oraclePrices();
    const lamportsBefore = await connection.getBalance(operator.publicKey);
    const zecBefore = await federation.zecBalance();
    const usdcBefore = await federation.usdcBalance();
    const refusal = async (trade: Promise<unknown>) => {
      let caught: unknown;
      await trade.catch((err) => (caught = err));
      assert.instanceOf(caught, SwapNotSentError);
      return String(caught);
    };

    const solIn = BigInt(LAMPORTS_PER_SOL / 10);
    const twiceFair = minZecOut("SOL", solIn, { asset: prices.sol, zec: prices.zec }, 0) * 2n;
    assert.include(await refusal(federation.swapToZec("SOL", solIn, twiceFair)), "below the oracle bound");
    assert.include(await refusal(federation.buyZecWithUsdc(1_000_000n, 1n)), "above the oracle bound");
    const misconfigured = actions({ zecSol: MARKETS.orca.solUsdc, zecUsdc: MARKETS.orca.solUsdc });
    assert.include(await refusal(misconfigured.swapToZec("SOL", solIn, 0n)), "doesn't pair SOL with Zolana ZEC");

    assert.equal(await connection.getBalance(operator.publicKey), lamportsBefore, "not even a transaction fee was paid");
    assert.equal(await federation.zecBalance(), zecBefore);
    assert.equal(await federation.usdcBalance(), usdcBefore);
  });

  it("returns cover to the relayer's token accounts: exact SOL and USDC bought with ZEC in one transaction, ZEC sent straight", async () => {
    const federation = actions();
    const prices = await oraclePrices();
    const relayer = Keypair.generate().publicKey;
    const relayerBalance = async (mint: PublicKey) => {
      try {
        return (await getAccount(connection, getAssociatedTokenAddressSync(mint, relayer))).amount;
      } catch {
        return 0n;
      }
    };
    // ZEC to pay with, as a stock would hold it.
    await federation.swapToZec("SOL", BigInt(3 * LAMPORTS_PER_SOL), 0n);

    const sol = BigInt(LAMPORTS_PER_SOL / 4);
    const solBound = maxZecIn("SOL", sol, { asset: prices.sol, zec: prices.zec }, DEVIATION_BPS);
    let zecBefore = await federation.zecBalance();
    const lamportsBefore = await connection.getBalance(operator.publicKey);
    const solReturn = await federation.returnCover("SOL", sol, relayer.toBase58(), solBound);
    assert.equal(await relayerBalance(MINTS.wsol), sol, "exactly the unit, as wrapped SOL the relayer can deposit");
    assert.isAtMost(Number(solReturn.spentZat), Number(solBound));
    assert.equal(await federation.zecBalance(), zecBefore - solReturn.spentZat);
    // Fees and the relayer's new account's rent only: the bought SOL went on.
    assert.isBelow(lamportsBefore - (await connection.getBalance(operator.publicKey)), 5_000_000);

    const usdc = 2_000_000n;
    const usdcBound = maxZecIn("USDC", usdc, { asset: prices.usdc, zec: prices.zec }, DEVIATION_BPS);
    const usdcBefore = await federation.usdcBalance();
    zecBefore = await federation.zecBalance();
    const usdcReturn = await federation.returnCover("USDC", usdc, relayer.toBase58(), usdcBound);
    assert.equal(await relayerBalance(MINTS.usdc), usdc);
    assert.equal(await federation.usdcBalance(), usdcBefore, "the federation keeps none of what it bought");
    assert.equal(await federation.zecBalance(), zecBefore - usdcReturn.spentZat);

    const zec = 1_000_000n;
    zecBefore = await federation.zecBalance();
    const zecReturn = await federation.returnCover("ZEC", zec, relayer.toBase58(), zec);
    assert.equal(zecReturn.spentZat, zec);
    assert.equal(await relayerBalance(MINTS.zec), zec);
    assert.equal(await federation.zecBalance(), zecBefore - zec);

    // A buy past the bound is refused before anything moves.
    zecBefore = await federation.zecBalance();
    let caught: unknown;
    await federation.returnCover("SOL", sol, relayer.toBase58(), 1n).catch((err) => (caught = err));
    assert.instanceOf(caught, SwapNotSentError);
    assert.equal(await relayerBalance(MINTS.wsol), sol);
    assert.equal(await federation.zecBalance(), zecBefore);

    const solFair = maxZecIn("SOL", sol, { asset: prices.sol, zec: prices.zec }, 0);
    console.log(`      returned ${sol} lamports for ${solReturn.spentZat} zat (${-shortfallBps(solReturn.spentZat, solFair)} bps over Pyth)`);
  });

  it("buys an exit refund's exact SOL (wrapped, ready to deposit) and USDC with ZEC, within the bound", async () => {
    const federation = actions();
    const prices = await oraclePrices();
    await federation.swapToZec("SOL", BigInt(2 * LAMPORTS_PER_SOL), 0n);

    const sol = BigInt(LAMPORTS_PER_SOL / 10);
    const solBound = maxZecIn("SOL", sol, { asset: prices.sol, zec: prices.zec }, DEVIATION_BPS);
    const wsolBefore = await tokenBalance(MINTS.wsol);
    let zecBefore = await federation.zecBalance();
    const solBuy = await federation.buyAssetWithZec("SOL", sol, solBound);
    assert.equal(await tokenBalance(MINTS.wsol), wsolBefore + sol, "exactly the refund, as wrapped SOL a deposit pays from");
    assert.isAtMost(Number(solBuy.spentZat), Number(solBound));
    assert.equal(await federation.zecBalance(), zecBefore - solBuy.spentZat);

    const usdc = 1_500_000n;
    const usdcBound = maxZecIn("USDC", usdc, { asset: prices.usdc, zec: prices.zec }, DEVIATION_BPS);
    const usdcBefore = await federation.usdcBalance();
    zecBefore = await federation.zecBalance();
    const usdcBuy = await federation.buyAssetWithZec("USDC", usdc, usdcBound);
    assert.equal(await federation.usdcBalance(), usdcBefore + usdc);
    assert.equal(await federation.zecBalance(), zecBefore - usdcBuy.spentZat);

    let caught: unknown;
    await federation.buyAssetWithZec("USDC", usdc, 1n).catch((err) => (caught = err));
    assert.instanceOf(caught, SwapNotSentError, "past the bound, refused before sending");
  });
});
