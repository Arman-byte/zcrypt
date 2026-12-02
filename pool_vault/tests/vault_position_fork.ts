import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  createTransferInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { assert } from "chai";
import BN from "bn.js";
import Decimal from "decimal.js";
import {
  IGNORE_CACHE,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  PDAUtil,
  PoolUtil,
  PriceMath,
  TickUtil,
  buildWhirlpoolClient,
} from "@orca-so/whirlpools-sdk";

import { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { UNCAPPED_TIER_LIMITS, programDataPda } from "../scripts/sol_pool";
import { poolAssetTreePda, poolAssetVaultPda, splPoolAssetPda } from "../scripts/join_split";
import { liquidityVaultPda, vaultConversionRate } from "../scripts/vault_op";
import { MARKETS, MINTS } from "../scripts/markets/addresses";
import { SigningWallet, sendBuilderAsWallet } from "../scripts/markets/send";
import { loadOrcaMarket, orcaSwap, quoteOrcaSwap } from "../scripts/markets/orca";
import { VaultChain } from "../federation/vault_chain";
import { genX25519Keypair } from "../scripts/stealth";
import { PYTH_FEED_IDS, pythPushFeedAccount } from "../federation/prices";

const ASSET_ID = 41;
const VAULT_ID = 5;

/// The two sides a vault can be entered with: the pool asset's mint and its Pyth feed.
const ZEC = { mint: MINTS.zec, feed: PYTH_FEED_IDS.ZEC, label: "ZEC" };
const SOL = { mint: MINTS.wsol, feed: PYTH_FEED_IDS.SOL, label: "SOL" };
/// The pair under test: `entry` is what the vault is entered with, `other` the side it buys.
const PAIRS = {
  zecUsdc: { name: "ZEC/USDC", whirlpool: MARKETS.orca.zecUsdc, entry: ZEC, other: MINTS.usdc, otherFeed: PYTH_FEED_IDS.USDC, wrongFeed: PYTH_FEED_IDS.SOL },
  zecSol: { name: "ZEC/SOL", whirlpool: MARKETS.orca.zecSol, entry: ZEC, other: MINTS.wsol, otherFeed: PYTH_FEED_IDS.SOL, wrongFeed: PYTH_FEED_IDS.USDC },
  solUsdc: { name: "SOL/USDC", whirlpool: MARKETS.orca.solUsdc, entry: SOL, other: MINTS.usdc, otherFeed: PYTH_FEED_IDS.USDC, wrongFeed: PYTH_FEED_IDS.ZEC },
  solZec: { name: "SOL/ZEC", whirlpool: MARKETS.orca.zecSol, entry: SOL, other: MINTS.zec, otherFeed: PYTH_FEED_IDS.ZEC, wrongFeed: PYTH_FEED_IDS.USDC },
};
const PAIR = PAIRS[(process.env.VAULT_PAIR ?? "zecUsdc") as keyof typeof PAIRS] ?? PAIRS.zecUsdc;
const ENTRY = PAIR.entry;
const OTHER_IS_SOL = PAIR.other.equals(MINTS.wsol);
const ENTRY_IS_SOL = ENTRY.mint.equals(MINTS.wsol);

describe(`a liquidity vault's real position (Orca ${PAIR.name}, mainnet clone)`, () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const connection = provider.connection;
  const program = anchor.workspace.SolZcashBridge as Program<SolZcashBridge>;

  const federationConfig = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], program.programId)[0];
  const splPoolAsset = splPoolAssetPda(program.programId, ASSET_ID);
  const poolAssetTree = poolAssetTreePda(program.programId, ASSET_ID);
  const poolTokenVault = poolAssetVaultPda(program.programId, ASSET_ID);
  const liquidityVault = liquidityVaultPda(program.programId, VAULT_ID);
  const whirlpool = PAIR.whirlpool;

  const authority = Keypair.generate();
  const operator = Keypair.generate();
  const trader = Keypair.generate();
  const stranger = Keypair.generate();
  const positionMint = Keypair.generate();

  /// What the pool's token vault is sent, standing in for deposits.
  let funded: bigint;
  let entryIsA: boolean;
  let tickLower: number;
  let tickUpper: number;
  let tickSpacing: number;
  let mintA: PublicKey;
  let mintB: PublicKey;

  const vaultTokenA = () => getAssociatedTokenAddressSync(mintA, liquidityVault, true);
  const vaultTokenB = () => getAssociatedTokenAddressSync(mintB, liquidityVault, true);
  const vaultEntry = () => getAssociatedTokenAddressSync(ENTRY.mint, liquidityVault, true);
  const position = () => PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, positionMint.publicKey).publicKey;
  const balance = async (account: PublicKey) => (await getAccount(connection, account)).amount;
  /// What the trader holds of one side: lamports for SOL, its token account otherwise.
  const traderHolds = async (mint: PublicKey) =>
    mint.equals(MINTS.wsol)
      ? BigInt(await connection.getBalance(trader.publicKey))
      : balance(getAssociatedTokenAddressSync(mint, trader.publicKey));
  const traderSpendable = async (mint: PublicKey) => {
    const held = await traderHolds(mint);
    const reserve = mint.equals(MINTS.wsol) ? BigInt(10 * LAMPORTS_PER_SOL) : 0n;
    return held > reserve ? held - reserve : 0n;
  };
  const traderQuote = () => traderHolds(PAIR.other);
  const traderEntry = () => traderHolds(ENTRY.mint);

  async function arbitrage(paid: bigint): Promise<bigint> {
    const share = (await traderSpendable(ENTRY.mint)) / 20n;
    return ENTRY_IS_SOL && share > paid / 4n ? paid / 4n : share;
  }

  async function fundOperator(sol: number): Promise<bigint> {
    const operatorWallet = new anchor.Wallet(operator) as SigningWallet;
    const account = getAssociatedTokenAddressSync(ENTRY.mint, operator.publicKey);
    if (ENTRY_IS_SOL) {
      await send(
        createAssociatedTokenAccountIdempotentInstruction(operator.publicKey, account, operator.publicKey, MINTS.wsol),
        SystemProgram.transfer({ fromPubkey: operator.publicKey, toPubkey: account, lamports: sol * LAMPORTS_PER_SOL }),
        createSyncNativeInstruction(account)
      );
    } else {
      await sendBuilderAsWallet(
        connection,
        operatorWallet,
        await orcaSwap(await loadOrcaMarket(connection, operatorWallet, MARKETS.orca.zecSol), MINTS.wsol, BigInt(sol * LAMPORTS_PER_SOL))
      );
    }
    return balance(account);
  }

  async function airdrop(to: PublicKey, sol: number) {
    const signature = await connection.requestAirdrop(to, sol * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(signature, "confirmed");
  }

  async function refusal(send: () => Promise<unknown>): Promise<string> {
    try {
      await send();
    } catch (err) {
      return String(err);
    }
    return "not refused";
  }

  async function pool() {
    const ctx = (await loadOrcaMarket(connection, new anchor.Wallet(operator) as SigningWallet, whirlpool)).pool;
    await ctx.refreshData();
    return ctx.getData();
  }

  const tickArray = (tick: number) =>
    PDAUtil.getTickArrayFromTickIndex(tick, tickSpacing, whirlpool, ORCA_WHIRLPOOL_PROGRAM_ID).publicKey;

  async function positionAccounts() {
    const data = await pool();
    return {
      operator: operator.publicKey,
      federationConfig,
      liquidityVault,
      whirlpool,
      position: position(),
      positionTokenAccount: getAssociatedTokenAddressSync(positionMint.publicKey, liquidityVault, true),
      vaultTokenA: vaultTokenA(),
      vaultTokenB: vaultTokenB(),
      poolVaultA: data.tokenVaultA,
      poolVaultB: data.tokenVaultB,
      tickArrayLower: tickArray(tickLower),
      tickArrayUpper: tickArray(tickUpper),
      whirlpoolProgram: ORCA_WHIRLPOOL_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
    };
  }

  const transferAccounts = (signer = operator) => ({
    operator: signer.publicKey,
    federationConfig,
    liquidityVault,
    splPoolAsset,
    poolTokenVault,
    vaultAssetAccount: vaultEntry(),
    tokenProgram: TOKEN_PROGRAM_ID,
  });

  async function markInstruction(bounds?: [BN, BN]) {
    const data = await pool();
    const [low, high] = bounds ?? [data.sqrtPrice.muln(999).divn(1000), data.sqrtPrice.muln(1001).divn(1000)];
    const hasPosition = !(await program.account.liquidityVault.fetch(liquidityVault)).position.equals(PublicKey.default);
    return program.methods
      .markLiquidityVault(low, high)
      .accountsPartial({
        operator: operator.publicKey,
        federationConfig,
        liquidityVault,
        whirlpool: hasPosition ? whirlpool : null,
        position: hasPosition ? position() : null,
        vaultTokenA: hasPosition ? vaultTokenA() : null,
        vaultTokenB: hasPosition ? vaultTokenB() : null,
        oracleA: hasPosition ? pythPushFeedAccount(feedA()) : null,
        oracleB: hasPosition ? pythPushFeedAccount(feedB()) : null,
      })
      .instruction();
  }

  /// The Pyth feeds for the pool's two tokens, in the pool's order.
  const feedA = () => (entryIsA ? ENTRY.feed : PAIR.otherFeed);
  const feedB = () => (entryIsA ? PAIR.otherFeed : ENTRY.feed);
  /// ⚠ An hour, for a fork: its Pyth accounts are copied once at startup and nothing updates them.
  const ORACLE_MAX_AGE_SECS = 3_600;
  const setOracle = (overrides: { feedA?: string; maxAge?: number; deviationBps?: number } = {}) =>
    program.methods
      .setVaultOracle(
        [...Buffer.from(overrides.feedA ?? feedA(), "hex")],
        [...Buffer.from(feedB(), "hex")],
        overrides.maxAge ?? ORACLE_MAX_AGE_SECS,
        overrides.deviationBps ?? 100,
        100
      )
      .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
      .signers([authority])
      .rpc();

  const send = (...instructions: anchor.web3.TransactionInstruction[]) =>
    provider.sendAndConfirm(new Transaction().add(...instructions), [operator]);

  async function netWindow(value: bigint, shares: bigint) {
    await program.methods
      .sealVaultWindow()
      .accountsPartial({ operator: operator.publicKey, federationConfig, liquidityVault })
      .signers([operator])
      .rpc();
    await send(
      await program.methods
        .netVaultWindow(new BN(value.toString()), new BN(shares.toString()))
        .accountsPartial({ operator: operator.publicKey, federationConfig, liquidityVault })
        .instruction(),
      await markInstruction()
    );
  }

  async function sdkValuation(): Promise<bigint> {
    const data = await pool();
    const client = buildWhirlpoolClient((await loadOrcaMarket(connection, new anchor.Wallet(operator) as SigningWallet, whirlpool)).ctx);
    const held = await client.getPosition(position(), IGNORE_CACHE);
    const pos = held.getData();
    const amounts = PoolUtil.getTokenAmountsFromLiquidity(
      pos.liquidity,
      data.sqrtPrice,
      PriceMath.tickIndexToSqrtPriceX64(pos.tickLowerIndex),
      PriceMath.tickIndexToSqrtPriceX64(pos.tickUpperIndex),
      false
    );
    const a = BigInt(amounts.tokenA.toString()) + BigInt(pos.feeOwedA.toString()) + (await balance(vaultTokenA()));
    const b = BigInt(amounts.tokenB.toString()) + BigInt(pos.feeOwedB.toString()) + (await balance(vaultTokenB()));
    // price = (√p / 2^64)² of B per A, in base units.
    const price = new Decimal(data.sqrtPrice.toString()).div(new Decimal(2).pow(64)).pow(2);
    const value = entryIsA ? new Decimal(a.toString()).add(new Decimal(b.toString()).div(price)) : new Decimal(b.toString()).add(new Decimal(a.toString()).mul(price));
    return BigInt(value.floor().toFixed(0));
  }

  async function valuationTolerance(): Promise<bigint> {
    const data = await pool();
    const square = BigInt(data.sqrtPrice.toString()) ** 2n;
    const q128 = 1n << 128n;
    const otherUnit = entryIsA ? (q128 + square - 1n) / square : (square + q128 - 1n) / q128;
    return otherUnit + 3n;
  }

  async function vaultSwap(inputMint: PublicKey, amount: bigint) {
    const market = await loadOrcaMarket(connection, new anchor.Wallet(operator) as SigningWallet, whirlpool);
    const quote = await quoteOrcaSwap(market, inputMint, amount, false);
    return program.methods
      .vaultSwap(new BN(amount.toString()), quote.otherAmountThreshold, quote.sqrtPriceLimit, quote.aToB)
      .accounts(await positionAccounts())
      .remainingAccounts([
        { pubkey: quote.tickArray0, isSigner: false, isWritable: true },
        { pubkey: quote.tickArray1, isSigner: false, isWritable: true },
        { pubkey: quote.tickArray2, isSigner: false, isWritable: true },
        { pubkey: PDAUtil.getOracle(ORCA_WHIRLPOOL_PROGRAM_ID, whirlpool).publicKey, isSigner: false, isWritable: true },
      ])
      .instruction();
  }

  async function traderSwap(inputMint: PublicKey, amount: bigint) {
    const wallet = new anchor.Wallet(trader) as SigningWallet;
    const market = await loadOrcaMarket(connection, wallet, whirlpool);
    await sendBuilderAsWallet(connection, wallet, await orcaSwap(market, inputMint, amount));
  }

  const openPosition = (mint: Keypair) =>
    program.methods
      .openVaultPosition()
      .accounts({
        operator: operator.publicKey,
        federationConfig,
        liquidityVault,
        splPoolAsset,
        whirlpool,
        positionMint: mint.publicKey,
        position: PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, mint.publicKey).publicKey,
        positionTokenAccount: getAssociatedTokenAddressSync(mint.publicKey, liquidityVault, true),
        mintA,
        mintB,
        vaultTokenA: vaultTokenA(),
        vaultTokenB: vaultTokenB(),
        whirlpoolProgram: ORCA_WHIRLPOOL_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([operator, mint])
      .rpc();

  before(async () => {
    await Promise.all([airdrop(operator.publicKey, 50), airdrop(trader.publicKey, 200), airdrop(stranger.publicKey, 2)]);

    await program.methods
      .initializeFederation(authority.publicKey, operator.publicKey, [...Keypair.generate().publicKey.toBytes()])
      .accounts({
        payer: provider.wallet.publicKey,
        federationConfig,
        program: program.programId,
        programData: programDataPda(program.programId),
        systemProgram: SystemProgram.programId,
      } as any)
      .rpc();
    await program.methods
      .createSplPoolAsset(ASSET_ID, UNCAPPED_TIER_LIMITS)
      .accounts({
        payer: provider.wallet.publicKey,
        federationConfig,
        authority: authority.publicKey,
        mint: ENTRY.mint,
        splPoolAsset,
        poolAssetTree,
        poolTokenVault,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([authority])
      .rpc();

    const traderWallet = new anchor.Wallet(trader) as SigningWallet;
    if (ENTRY_IS_SOL) {
      // SOL from the faucet; half of it becomes the other side.
      await traderSwap(MINTS.wsol, BigInt(50 * LAMPORTS_PER_SOL));
    } else {
      await sendBuilderAsWallet(
        connection,
        traderWallet,
        await orcaSwap(await loadOrcaMarket(connection, traderWallet, MARKETS.orca.zecSol), MINTS.wsol, BigInt(100 * LAMPORTS_PER_SOL))
      );
      await traderSwap(MINTS.zec, (await traderEntry()) / 2n);
    }

    // The operator's tokens stand in for the deposits of a window's allocators.
    const operatorEntry = getAssociatedTokenAddressSync(ENTRY.mint, operator.publicKey);
    funded = await fundOperator(5);
    await send(createTransferInstruction(operatorEntry, poolTokenVault, operator.publicKey, funded));

    const data = await pool();
    entryIsA = data.tokenMintA.equals(ENTRY.mint);
    mintA = data.tokenMintA;
    mintB = data.tokenMintB;
    tickSpacing = data.tickSpacing;
    const halfWidth = Math.max(3 * tickSpacing, 48);
    tickLower = TickUtil.getInitializableTickIndex(data.tickCurrentIndex - halfWidth, tickSpacing);
    tickUpper = TickUtil.getInitializableTickIndex(data.tickCurrentIndex + halfWidth, tickSpacing);
    console.log(
      `      ${PAIR.name}: fee ${data.feeRate / 10_000}%, spacing ${tickSpacing}, ${ENTRY.label} is ${entryIsA ? "A" : "B"}; ` +
        `the window allocates ${funded} base units`
    );

    await program.methods
      .createLiquidityVault(VAULT_ID, 0, whirlpool, tickLower, tickUpper)
      .accounts({
        payer: provider.wallet.publicKey,
        federationConfig,
        authority: authority.publicKey,
        splPoolAsset,
        liquidityVault,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([authority])
      .rpc();

    await netWindow(funded, funded);
    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.undeployed.toString(), funded.toString());
    assert.equal(vault.deployed.toString(), funded.toString());
  });

  it("opens a position the vault PDA owns, on its own market and range", async () => {
    // Not before the authority has said what the marks are held to.
    const early = await refusal(() => openPosition(Keypair.generate()));
    assert.match(early, /VaultOracleInvalid/, "no position without an oracle to mark it against");
    await setOracle();

    await program.methods
      .openVaultPosition()
      .accounts({
        operator: operator.publicKey,
        federationConfig,
        liquidityVault,
        splPoolAsset,
        whirlpool,
        positionMint: positionMint.publicKey,
        position: position(),
        positionTokenAccount: getAssociatedTokenAddressSync(positionMint.publicKey, liquidityVault, true),
        mintA,
        mintB,
        vaultTokenA: vaultTokenA(),
        vaultTokenB: vaultTokenB(),
        whirlpoolProgram: ORCA_WHIRLPOOL_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([operator, positionMint])
      .rpc();

    const nft = await getAccount(connection, getAssociatedTokenAddressSync(positionMint.publicKey, liquidityVault, true));
    assert.equal(nft.amount, 1n);
    assert.isTrue(nft.owner.equals(liquidityVault));

    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.isTrue(vault.position.equals(position()));
    assert.equal(vault.assetIsA, entryIsA);

    const client = buildWhirlpoolClient((await loadOrcaMarket(connection, new anchor.Wallet(operator) as SigningWallet, whirlpool)).ctx);
    const pos = (await client.getPosition(position(), IGNORE_CACHE)).getData();
    assert.equal(pos.tickLowerIndex, tickLower);
    assert.equal(pos.tickUpperIndex, tickUpper);

    // A second position is refused: a range is a vault.
    const again = Keypair.generate();
    assert.match(
      await refusal(() =>
        program.methods
          .openVaultPosition()
          .accounts({
            operator: operator.publicKey,
            federationConfig,
            liquidityVault,
            splPoolAsset,
            whirlpool,
            positionMint: again.publicKey,
            position: PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, again.publicKey).publicKey,
            positionTokenAccount: getAssociatedTokenAddressSync(again.publicKey, liquidityVault, true),
            mintA,
            mintB,
            vaultTokenA: vaultTokenA(),
            vaultTokenB: vaultTokenB(),
            whirlpoolProgram: ORCA_WHIRLPOOL_PROGRAM_ID,
            tokenProgram: TOKEN_PROGRAM_ID,
          } as any)
          .signers([operator, again])
          .rpc()
      ),
      /VaultPositionExists/
    );
  });

  it("★ reads Orca's pool as the SDK does, and a sandwiched mark fails rather than lands", async () => {
    await send(await markInstruction());
    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    const data = await pool();
    assert.equal(vault.markedSqrtPrice.toString(), data.sqrtPrice.toString(), "the program's read of the pool is the SDK's");
    assert.equal(vault.deployed.toString(), funded.toString(), "nothing deployed yet: the vault is worth what it is owed");

    const wrong: [BN, BN] = [data.sqrtPrice.muln(1010).divn(1000), data.sqrtPrice.muln(1020).divn(1000)];
    assert.match(await refusal(async () => send(await markInstruction(wrong))), /VaultPriceOutOfBounds/);
  });

  it("★ holds every mark to Pyth: the configured feeds, fresh, and near the pool's price", async () => {
    const data = await pool();
    const poolPrice = new Decimal(data.sqrtPrice.toString()).div(new Decimal(2).pow(64)).pow(2);
    console.log(`      pool: ${poolPrice.toSignificantDigits(8)} B per A (base units)`);

    await setOracle({ feedA: PAIR.wrongFeed });
    assert.match(await refusal(async () => send(await markInstruction())), /VaultOracleInvalid/);

    // An age limit the copied price is past.
    await setOracle({ maxAge: 1 });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.match(await refusal(async () => send(await markInstruction())), /VaultOracleStale/);

    // And the configured feeds, fresh enough: the mark lands.
    await setOracle();
    await send(await markInstruction());
  });

  it("moves only what the windows netted, and only for the operator", async () => {
    assert.match(
      await refusal(() =>
        program.methods.vaultPull(new BN((funded + 1n).toString())).accounts(transferAccounts()).signers([operator]).rpc()
      ),
      /VaultTransferExceedsNet/
    );
    assert.match(
      await refusal(() =>
        program.methods.vaultPull(new BN(1)).accounts(transferAccounts(stranger)).signers([stranger]).rpc()
      ),
      /NotFederationRole/
    );
    assert.match(
      await refusal(() => program.methods.vaultPush(new BN(1)).accounts(transferAccounts()).signers([operator]).rpc()),
      /VaultTransferExceedsNet/,
      "nothing is owed to the pool yet"
    );
  });

  it("★ deploys the window's net — pull, swap half, add liquidity — and the on-chain mark is the SDK's valuation", async () => {
    const poolBefore = await balance(poolTokenVault);
    await program.methods.vaultPull(new BN(funded.toString())).accounts(transferAccounts()).signers([operator]).rpc();
    assert.equal(poolBefore - (await balance(poolTokenVault)), funded, "the window's tokens left the pool's vault");
    assert.equal(await balance(vaultEntry()), funded, "and arrived in the vault's own account");

    // Half becomes the other side on the vault's own pool.
    await send(await vaultSwap(ENTRY.mint, funded / 2n));

    // All of both sides that fits the range at this price.
    const data = await pool();
    const [a, b] = [await balance(vaultTokenA()), await balance(vaultTokenB())];
    const liquidity = PoolUtil.estimateMaxLiquidityFromTokenAmounts(data.sqrtPrice, tickLower, tickUpper, {
      tokenA: new BN(a.toString()),
      tokenB: new BN(b.toString()),
    })
      .muln(99)
      .divn(100);
    await send(
      await program.methods
        .vaultIncreaseLiquidity(liquidity, new BN(a.toString()), new BN(b.toString()))
        .accounts(await positionAccounts())
        .instruction()
    );

    await send(await markInstruction());
    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    const deployed = BigInt(vault.deployed.toString());
    const sdk = await sdkValuation();
    console.log(`      on-chain mark ${deployed}, SDK ${sdk}, allocated ${funded} (base units of ${ENTRY.label})`);
    assert.isTrue(deployed <= sdk, "the program never values the vault above the SDK");
    assert.isTrue(sdk - deployed <= (await valuationTolerance()), `and undercounts by rounding only (${sdk - deployed})`);
    // What the deployment cost is the swap's fee and slippage, no more.
    assert.isAbove(Number(deployed), Number(funded) * 0.98, "deploying cost only the swap's fee");
    assert.equal(vault.undeployed.toString(), "0");
  });

  it("★ earns real fees from real trades, collects them, and the mark still matches the SDK", async () => {
    const before = [await balance(vaultTokenA()), await balance(vaultTokenB())];
    // Round trips through the range.
    for (let i = 0; i < 3; i++) {
      const quoteBefore = await traderQuote();
      await traderSwap(ENTRY.mint, funded / 4n);
      await traderSwap(PAIR.other, (await traderQuote()) - quoteBefore);
    }
    await send(await markInstruction());
    await send(await program.methods.vaultCollectFees().accounts(await positionAccounts()).instruction());
    const after = [await balance(vaultTokenA()), await balance(vaultTokenB())];
    assert.isTrue(after[0] > before[0] || after[1] > before[1], "the position earned fees and the vault collected them");
    console.log(`      fees collected: ${after[0] - before[0]} A, ${after[1] - before[1]} B`);

    await send(await markInstruction());
    const deployed = BigInt((await program.account.liquidityVault.fetch(liquidityVault)).deployed.toString());
    const sdk = await sdkValuation();
    assert.isTrue(deployed <= sdk, "never above the SDK's valuation");
    assert.isTrue(sdk - deployed <= (await valuationTolerance()), `rounding only (${sdk - deployed})`);
  });

  it("refuses to work the position in a pool moved away from the mark", async () => {
    const marked = BigInt((await program.account.liquidityVault.fetch(liquidityVault)).markedSqrtPrice.toString());
    const moved = async () => {
      const now = BigInt((await pool()).sqrtPrice.toString());
      return Number(now > marked ? now - marked : marked - now) / Number(marked);
    };
    // The pool is deep; the trader needs real size.
    await airdrop(trader.publicKey, 20_000);
    const traderWallet = new anchor.Wallet(trader) as SigningWallet;
    const pusher = ENTRY_IS_SOL ? ENTRY.mint : PAIR.other;
    if (!ENTRY_IS_SOL && !OTHER_IS_SOL) {
      const solUsdc = await loadOrcaMarket(connection, traderWallet, MARKETS.orca.solUsdc);
      for (let i = 0; i < 4; i++) {
        await sendBuilderAsWallet(connection, traderWallet, await orcaSwap(solUsdc, MINTS.wsol, BigInt(4_000 * LAMPORTS_PER_SOL)));
      }
    }
    console.log(`      the trader holds ${await traderHolds(pusher)} base units to move the pool with`);
    // In steps: one swap across that many ticks outruns a transaction's compute budget.
    const step = (await traderSpendable(pusher)) / 40n;
    for (let i = 0; i < 40 && (await moved()) < 0.008; i++) {
      await traderSwap(pusher, step);
    }
    console.log(`      the pool moved ${((await moved()) * 100).toFixed(2)}% in sqrt price from the mark`);
    assert.isAbove(await moved(), 0.005, "the trades moved the pool past the tolerance");
    const increase = await program.methods
      .vaultIncreaseLiquidity(new BN(1), new BN(1), new BN(1))
      .accounts(await positionAccounts())
      .instruction();
    assert.match(await refusal(() => send(increase)), /VaultPriceOutOfBounds/);
    assert.match(await refusal(async () => send(await markInstruction())), /VaultPriceDeviatesFromOracle/);

    const other = pusher.equals(ENTRY.mint) ? PAIR.other : ENTRY.mint;
    const back = (await traderSpendable(other)) / 40n;
    for (let i = 0; i < 60 && (await moved()) > 0.001; i++) {
      const now = BigInt((await pool()).sqrtPrice.toString());
      // Token A in lowers the price, B in raises it.
      const down = now > marked;
      const sellEntry = down === entryIsA;
      const mint = sellEntry ? ENTRY.mint : PAIR.other;
      await traderSwap(mint, mint.equals(pusher) ? step / 4n : back);
    }
    console.log(`      walked back to ${((await moved()) * 100).toFixed(2)}% from the original mark`);
    await send(await markInstruction());
  });

  it("★ a redemption's tokens come home: decrease, swap, push — and the pool's vault is whole", async () => {
    const before = await program.account.liquidityVault.fetch(liquidityVault);
    const [shares, deployed] = [BigInt(before.totalShares.toString()), BigInt(before.deployed.toString())];
    // A quarter of the shares redeemed, at the vault's own redeem rate.
    const burned = shares / 4n;
    const rate = (deployed * 1_000_000_000_000n) / shares;
    const paid = (burned * rate) / 1_000_000_000_000n;
    await netWindow(-paid, -burned);
    assert.equal((await program.account.liquidityVault.fetch(liquidityVault)).owedToPool.toString(), paid.toString());

    // Out of the position, a little more than owed so the swap's fee is covered.
    const client = buildWhirlpoolClient((await loadOrcaMarket(connection, new anchor.Wallet(operator) as SigningWallet, whirlpool)).ctx);
    const liquidity = (await client.getPosition(position(), IGNORE_CACHE)).getData().liquidity;
    const share = liquidity.mul(new BN((paid * 105n).toString())).div(new BN((deployed * 100n).toString()));
    await send(
      await program.methods
        .vaultDecreaseLiquidity(share, new BN(0), new BN(0))
        .accounts(await positionAccounts())
        .instruction()
    );
    // The other side back to the entry side.
    const other = entryIsA ? await balance(vaultTokenB()) : await balance(vaultTokenA());
    await send(await vaultSwap(PAIR.other, other));

    const poolBefore = await balance(poolTokenVault);
    assert.isAtLeast(Number(await balance(vaultEntry())), Number(paid), "enough to pay the pool back");
    await program.methods.vaultPush(new BN(paid.toString())).accounts(transferAccounts()).signers([operator]).rpc();
    assert.equal((await balance(poolTokenVault)) - poolBefore, paid, "★ the redeemed value is back where its notes claim it");

    const after = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(after.owedToPool.toString(), "0");
    assert.match(
      await refusal(() => program.methods.vaultPush(new BN(1)).accounts(transferAccounts()).signers([operator]).rpc()),
      /VaultTransferExceedsNet/,
      "and not one unit more than was owed"
    );

    await send(await markInstruction());
    const marked = await program.account.liquidityVault.fetch(liquidityVault);
    const priceBefore = Number(deployed) / Number(shares);
    const priceAfter = Number(marked.deployed.toString()) / Number(marked.totalShares.toString());
    console.log(`      share price ${priceBefore.toFixed(6)} → ${priceAfter.toFixed(6)}`);
    assert.isAbove(priceAfter, priceBefore * 0.99, "a redemption costs the remaining holders only the swap's fee");
  });

  it("★ the federation's rebalance deploys a new window's net, and returns a redemption's, on its own", async () => {
    // The same boundary the federation runs (vault_windows.ts → vault_chain.ts), against the real pool.
    const chain = new VaultChain(connection, program, operator, genX25519Keypair().privateKey);
    const client = () =>
      loadOrcaMarket(connection, new anchor.Wallet(operator) as SigningWallet, whirlpool).then((m) => buildWhirlpoolClient(m.ctx));
    const liquidity = async () => BigInt((await (await client()).getPosition(position(), IGNORE_CACHE)).getData().liquidity.toString());

    // More deposits arrive for a new window's allocators.
    const operatorEntry = getAssociatedTokenAddressSync(ENTRY.mint, operator.publicKey);
    const arrived = await fundOperator(3);
    await send(createTransferInstruction(operatorEntry, poolTokenVault, operator.publicKey, arrived));

    let vault = await program.account.liquidityVault.fetch(liquidityVault);
    const [shares, deployed] = [BigInt(vault.totalShares.toString()), BigInt(vault.deployed.toString())];
    const minted = (arrived * ((shares * 1_000_000_000_000n) / deployed)) / 1_000_000_000_000n;
    await netWindow(arrived, minted);

    const liquidityBefore = await liquidity();
    const signatures = await chain.rebalanceVault(VAULT_ID);
    console.log(`      deployed ${arrived} base units in ${signatures.length} transaction(s)`);
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.undeployed.toString(), "0", "everything the window netted left the pool");
    assert.isTrue((await liquidity()) > liquidityBefore, "and went into the position");
    // Loose leftovers are the ratio's rounding, not a stranded half.
    const square = BigInt((await pool()).sqrtPrice.toString()) ** 2n;
    const looseValue =
      (await balance(vaultEntry())) +
      (entryIsA ? ((await balance(vaultTokenB())) * (1n << 128n)) / square : ((await balance(vaultTokenA())) * square) / (1n << 128n));
    assert.isBelow(Number(looseValue), Number(arrived) * 0.02, `little left loose (${looseValue} of ${arrived})`);
    await send(await markInstruction());
    const afterDeploy = BigInt((await program.account.liquidityVault.fetch(liquidityVault)).deployed.toString());
    const sdk = await sdkValuation();
    assert.isTrue(afterDeploy <= sdk && sdk - afterDeploy <= (await valuationTolerance()), `the mark still matches the SDK (${sdk - afterDeploy})`);

    // Now a window of redemptions: a third of the shares.
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    const s2 = BigInt(vault.totalShares.toString());
    const d2 = BigInt(vault.deployed.toString());
    const burned = s2 / 3n;
    const paid = (burned * ((d2 * 1_000_000_000_000n) / s2)) / 1_000_000_000_000n;
    await netWindow(-paid, -burned);
    const poolBefore = await balance(poolTokenVault);
    await chain.rebalanceVault(VAULT_ID);
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.owedToPool.toString(), "0", "the redemption was paid back in full");
    assert.equal((await balance(poolTokenVault)) - poolBefore, paid, "★ to the unit, into the pool's vault");

    await send(await markInstruction());
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    const before = Number(d2) / Number(s2);
    const after = Number(vault.deployed.toString()) / Number(vault.totalShares.toString());
    console.log(`      share price ${before.toFixed(6)} → ${after.toFixed(6)} across the federation's two rebalances`);
    assert.isAbove(after, before * 0.99, "the remaining holders paid only swap fees");

    // Nothing left to do: a second pass is a no-op.
    const idle = await chain.rebalanceVault(VAULT_ID);
    assert.isAtMost(idle.length, 1, "run again, it has (almost) nothing left to move");
  });

  it("★ with the fees set, trading fees pay the treasury 9.5%, and the LAST holder can leave without sealing the vault for good", async () => {
    const withdrawFee = Math.max(10, Math.ceil((await pool()).feeRate / 100));
    await program.methods
      .setVaultFees(withdrawFee, 950, authority.publicKey)
      .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
      .signers([authority])
      .rpc();
    assert.match(
      await refusal(() =>
        program.methods
          .setVaultFees(101, 950, authority.publicKey)
          .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
          .signers([authority])
          .rpc()
      ),
      /VaultFeeOutOfRange/,
      "a withdrawal fee above 1% is refused"
    );
    assert.match(
      await refusal(() =>
        program.methods
          .setVaultFees(10, 950, stranger.publicKey)
          .accounts({ authority: stranger.publicKey, federationConfig, liquidityVault } as any)
          .signers([stranger])
          .rpc()
      ),
      /ConstraintHasOne|has_one|2001/,
      "and only the authority sets them"
    );

    // Trades earn the position fees; the claim collects them, cuts 9.5%, and sends that to the treasury.
    const chain = new VaultChain(connection, program, operator, genX25519Keypair().privateKey);
    await send(await markInstruction());
    const feeLeg = ENTRY_IS_SOL ? funded * 4n : funded / 4n;
    for (let i = 0; i < 3; i++) {
      const quoteBefore = await traderQuote();
      await traderSwap(ENTRY.mint, feeLeg);
      await traderSwap(PAIR.other, (await traderQuote()) - quoteBefore);
    }
    await send(await markInstruction());
    const accrued = await program.account.liquidityVault.fetch(liquidityVault);
    const looseBefore = [await balance(vaultTokenA()), await balance(vaultTokenB())];
    assert.isNotNull(await chain.claimProtocolFees(VAULT_ID));
    const treasuryA = await balance(getAssociatedTokenAddressSync(mintA, authority.publicKey));
    const treasuryB = await balance(getAssociatedTokenAddressSync(mintB, authority.publicKey));
    console.log(`      treasury received ${treasuryA} A + ${treasuryB} B`);
    assert.isTrue(treasuryA > 0n || treasuryB > 0n, "★ the business was paid from the trading fees");
    const claimed = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(claimed.protocolFeeA.toString(), "0");
    assert.equal(claimed.protocolFeeB.toString(), "0");
    const collectedA = (await balance(vaultTokenA())) + treasuryA - looseBefore[0];
    const collectedB = (await balance(vaultTokenB())) + treasuryB - looseBefore[1];
    for (const [paid, collected] of [
      [treasuryA, collectedA],
      [treasuryB, collectedB],
    ]) {
      if (collected === 0n) continue;
      assert.isAtMost(Number(paid), (Number(collected) * 950) / 10_000 + 2, "never more than 9.5% of the fees");
    }
    assert.isTrue(BigInt(accrued.feeSeenA.toString()) >= 0n);

    // The mark after the claim: the holders' value is unchanged by it.
    await send(await markInstruction());
    const beforeExit = await program.account.liquidityVault.fetch(liquidityVault);
    const shares = BigInt(beforeExit.totalShares.toString());
    const deployed = BigInt(beforeExit.deployed.toString());

    const rate = vaultConversionRate({ totalShares: shares, deployed, withdrawFeeBps: BigInt(withdrawFee) }, "redeem");
    assert.equal(
      rate,
      (deployed * BigInt(10_000 - withdrawFee) * 1_000_000_000_000n) / (shares * 10_000n),
      "the program's rate, less the fee"
    );
    const paid = (shares * rate) / 1_000_000_000_000n;
    await netWindow(-paid, -shares);
    const poolBefore = await balance(poolTokenVault);

    let vault = await program.account.liquidityVault.fetch(liquidityVault);
    let windows = 0;
    for (; windows < 8 && vault.owedToPool.toString() !== "0"; windows++) {
      const priceBefore = (await pool()).sqrtPrice;
      await chain.rebalanceVault(VAULT_ID);
      await send(await markInstruction());
      vault = await program.account.liquidityVault.fetch(liquidityVault);
      console.log(`      window ${windows + 1}: still owed ${vault.owedToPool} of ${paid}`);
      if (vault.owedToPool.toString() === "0") break;
      const moved = (await pool()).sqrtPrice;
      if (!moved.eq(priceBefore)) await traderSwap(ENTRY.mint, await arbitrage(paid));
      await send(await markInstruction());
    }
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.owedToPool.toString(), "0", `★ the last holder was paid back in full (${windows + 1} window(s))`);
    assert.equal((await balance(poolTokenVault)) - poolBefore, paid, "to the unit");
    await send(await markInstruction());
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.isFalse(vault.sealed, "★ the vault marks and reopens");
    assert.equal(vault.totalShares.toString(), "0");
    console.log(`      left in the empty vault after the exit: ${vault.deployed} base units`);
  });

  it("★ even with NO withdrawal fee, a last-holder exit never seals the vault: it repays what it can, window by window", async () => {
    const chain = new VaultChain(connection, program, operator, genX25519Keypair().privateKey);
    await program.methods
      .setVaultFees(0, 950, authority.publicKey)
      .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
      .signers([authority])
      .rpc();

    // A new holder: the operator's tokens stand in for deposits into the pool.
    const operatorEntry = getAssociatedTokenAddressSync(ENTRY.mint, operator.publicKey);
    const arrived = await fundOperator(3);
    await send(createTransferInstruction(operatorEntry, poolTokenVault, operator.publicKey, arrived));
    let vault = await program.account.liquidityVault.fetch(liquidityVault);
    const minted = vaultConversionRate(
      { totalShares: BigInt(vault.totalShares.toString()), deployed: BigInt(vault.deployed.toString()), withdrawFeeBps: 0n },
      "allocate"
    );
    await netWindow(arrived, (arrived * minted) / 1_000_000_000_000n);
    await chain.rebalanceVault(VAULT_ID);
    await send(await markInstruction());

    // Everything out, with nothing kept back to pay for the exit.
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    const shares = BigInt(vault.totalShares.toString());
    const paid = (shares * vaultConversionRate({ totalShares: shares, deployed: BigInt(vault.deployed.toString()), withdrawFeeBps: 0n }, "redeem")) / 1_000_000_000_000n;
    await netWindow(-paid, -shares);

    let windows = 0;
    let owed = paid;
    for (; windows < 10; windows++) {
      await chain.rebalanceVault(VAULT_ID);
      // ★ The mark must pass every window — this is what failed before.
      await send(await markInstruction());
      vault = await program.account.liquidityVault.fetch(liquidityVault);
      assert.isFalse(vault.sealed, `window ${windows + 1}: the vault reopened`);
      console.log(`      window ${windows + 1}: still owed ${vault.owedToPool} of ${paid}`);
      const now = BigInt(vault.owedToPool.toString());
      assert.isTrue(now <= owed, "the debt never grows");
      owed = now;
      if (now === 0n) break;
      // Arbitrage brings the price back between windows.
      await traderSwap(ENTRY.mint, await arbitrage(paid));
      await send(await markInstruction());
    }
    console.log(`      after ${windows + 1} window(s): ${paid - owed} of ${paid} repaid, and the vault open throughout`);
    assert.isTrue(owed < paid, "it repaid something");
    assert.isFalse(vault.sealed);
  });
});
