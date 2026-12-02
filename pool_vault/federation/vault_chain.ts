import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { KeyObject } from "crypto";
import BN from "bn.js";
import {
  IGNORE_CACHE,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  PDAUtil,
  PoolUtil,
  PriceMath,
  WhirlpoolData,
  buildWhirlpoolClient,
} from "@orca-so/whirlpools-sdk";

import { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { decryptComplianceEnvelope } from "../scripts/stealth";
import { loadOrcaMarket, quoteOrcaSwap } from "../scripts/markets/orca";
import { SigningWallet } from "../scripts/markets/send";
import { decodeVaultOpIntent } from "./vault_netting";
import { pythPushFeedAccount } from "./prices";
import { OpenVaultOp, VaultActions, VaultView, liquidityToReturn, splitForRange } from "./vault_windows";

const CLOSES_PER_TRANSACTION = 8;
const DRIFT_LIMIT_BPS = 45n;
/// The mark's price bounds, either side of the price read just before it.
const MARK_BOUNDS_BPS = 10;
const DEPLOY_ROUNDS = 3;
const LOOSE_DUST_BPS = 20n;
const MIN_DEPLOY_UNITS = 10_000n;
const Q128 = 1n << 128n;
const U128_MAX = new BN(1).shln(128).subn(1);

export class VaultChain implements VaultActions {
  constructor(
    private readonly connection: Connection,
    private readonly program: anchor.Program<SolZcashBridge>,
    private readonly operator: Keypair,
    private readonly intentKey: KeyObject
  ) {}

  private get federationConfig(): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], this.program.programId)[0];
  }

  private vaultPda(vaultId: number): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("liquidity_vault"), Buffer.from([vaultId])], this.program.programId)[0];
  }

  private assetPda(seed: string, assetId: number): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from(seed), Buffer.from([assetId])], this.program.programId)[0];
  }

  private send(instructions: TransactionInstruction[]): Promise<string> {
    return this.program.provider.sendAndConfirm!(new Transaction().add(...instructions), [this.operator]);
  }

  private wallet(): SigningWallet {
    return new anchor.Wallet(this.operator) as SigningWallet;
  }

  async liquidityVaults(): Promise<VaultView[]> {
    return (await this.program.account.liquidityVault.all()).map(({ account }) => ({
      vaultId: account.vaultId,
      assetId: account.assetId,
      totalShares: BigInt(account.totalShares.toString()),
      deployed: BigInt(account.deployed.toString()),
      pendingOps: account.pendingOps,
      sealed: account.sealed,
      netted: account.netted,
      window: account.window,
      hasPosition: !account.position.equals(PublicKey.default),
      undeployed: BigInt(account.undeployed.toString()),
      owedToPool: BigInt(account.owedToPool.toString()),
      valuedAtMs: account.valuedAt.toNumber() * 1000,
    }));
  }

  async vaultTotals(vaultId: number): Promise<{ totalShares: bigint; deployed: bigint; withdrawFeeBps: bigint }> {
    const account: any = await this.program.account.liquidityVault.fetch(this.vaultPda(vaultId));
    return {
      totalShares: BigInt(account.totalShares.toString()),
      deployed: BigInt(account.deployed.toString()),
      withdrawFeeBps: BigInt(account.withdrawFeeBps ?? 0),
    };
  }

  async openVaultOps(vaultId: number): Promise<OpenVaultOp[]> {
    const records = (await this.program.account.vaultOpRecord.all()).filter((r) => r.account.vaultId === vaultId);
    return records.map(({ publicKey, account }) => {
      const open: OpenVaultOp = { id: publicKey.toBase58(), payer: account.payer.toBase58() };
      try {
        open.op = {
          inType: account.inType,
          outType: account.outType,
          rate: BigInt(account.rate.toString()),
          amountDigest: BigInt("0x" + Buffer.from(account.amountDigest).toString("hex")),
          intent: decodeVaultOpIntent(
            decryptComplianceEnvelope(this.intentKey, {
              ephemeralPubkey: Buffer.from(account.ephemeralPubkey),
              iv: Buffer.from(account.iv),
              ciphertext: Buffer.from(account.ciphertext),
              tag: Buffer.from(account.tag),
            })
          ),
        };
      } catch (err) {
        open.problem = err instanceof Error ? err.message : String(err);
      }
      return open;
    });
  }

  private windowAccounts(vaultId: number) {
    return { operator: this.operator.publicKey, federationConfig: this.federationConfig, liquidityVault: this.vaultPda(vaultId) };
  }

  async sealVaultWindow(vaultId: number): Promise<string> {
    return this.send([await this.program.methods.sealVaultWindow().accounts(this.windowAccounts(vaultId)).instruction()]);
  }

  async closeVaultOps(vaultId: number, ops: OpenVaultOp[]): Promise<string[]> {
    const signatures: string[] = [];
    for (let i = 0; i < ops.length; i += CLOSES_PER_TRANSACTION) {
      const batch = ops.slice(i, i + CLOSES_PER_TRANSACTION);
      const instruction = await this.program.methods
        .closeVaultOps()
        .accounts(this.windowAccounts(vaultId))
        .remainingAccounts([
          ...batch.map((o) => ({ pubkey: new PublicKey(o.id), isSigner: false, isWritable: true })),
          ...batch.map((o) => ({ pubkey: new PublicKey(o.payer), isSigner: false, isWritable: true })),
        ])
        .instruction();
      signatures.push(await this.send([instruction]));
    }
    return signatures;
  }

  async netVault(vaultId: number, netValue: bigint, netShares: bigint): Promise<string> {
    const net = await this.program.methods
      .netVaultWindow(new BN(netValue.toString()), new BN(netShares.toString()))
      .accounts(this.windowAccounts(vaultId))
      .instruction();
    return this.send([net]);
  }

  async markVault(vaultId: number): Promise<string> {
    return this.send([await this.markInstruction(vaultId)]);
  }

  async claimProtocolFees(vaultId: number): Promise<string | null> {
    const vaultKey = this.vaultPda(vaultId);
    const vault: any = await this.program.account.liquidityVault.fetch(vaultKey);
    if (vault.position.equals(PublicKey.default) || vault.treasury.equals(PublicKey.default)) return null;
    const nothingAccrued = vault.protocolFeeA.isZero() && vault.protocolFeeB.isZero();
    if (Number(vault.performanceFeeBps) === 0 && nothingAccrued) return null;
    const pool = await this.poolData(vault.market);
    const ctx = this.context(vaultId, vault, pool);
    const market = await loadOrcaMarket(this.connection, this.wallet(), vault.market);
    const liquidity = (await buildWhirlpoolClient(market.ctx).getPosition(vault.position, IGNORE_CACHE)).getData().liquidity;
    if (liquidity.isZero() && nothingAccrued) return null;
    const treasuryA = getAssociatedTokenAddressSync(pool.tokenMintA, vault.treasury, true);
    const treasuryB = getAssociatedTokenAddressSync(pool.tokenMintB, vault.treasury, true);
    const payer = this.operator.publicKey;
    return this.send([
      createAssociatedTokenAccountIdempotentInstruction(payer, treasuryA, vault.treasury, pool.tokenMintA),
      createAssociatedTokenAccountIdempotentInstruction(payer, treasuryB, vault.treasury, pool.tokenMintB),
      ...(liquidity.isZero() ? [] : [await this.program.methods.vaultCollectFees().accounts(ctx.positionAccounts).instruction()]),
      await this.program.methods
        .claimProtocolFees()
        .accounts({
          operator: payer,
          federationConfig: this.federationConfig,
          liquidityVault: vaultKey,
          vaultTokenA: ctx.positionAccounts.vaultTokenA,
          vaultTokenB: ctx.positionAccounts.vaultTokenB,
          treasuryTokenA: treasuryA,
          treasuryTokenB: treasuryB,
          tokenProgram: TOKEN_PROGRAM_ID,
        } as any)
        .instruction(),
    ]);
  }

  private async markInstruction(vaultId: number): Promise<TransactionInstruction> {
    const vaultKey = this.vaultPda(vaultId);
    const vault = await this.program.account.liquidityVault.fetch(vaultKey);
    const hasPosition = !vault.position.equals(PublicKey.default);
    let bounds: [BN, BN] = [new BN(0), U128_MAX];
    let accounts: Record<string, PublicKey | null> = {
      whirlpool: null,
      position: null,
      vaultTokenA: null,
      vaultTokenB: null,
      oracleA: null,
      oracleB: null,
    };
    if (hasPosition) {
      const pool = await this.poolData(vault.market);
      bounds = [
        pool.sqrtPrice.muln(10_000 - MARK_BOUNDS_BPS).divn(10_000),
        pool.sqrtPrice.muln(10_000 + MARK_BOUNDS_BPS).divn(10_000),
      ];
      accounts = {
        whirlpool: vault.market,
        position: vault.position,
        vaultTokenA: getAssociatedTokenAddressSync(pool.tokenMintA, vaultKey, true),
        vaultTokenB: getAssociatedTokenAddressSync(pool.tokenMintB, vaultKey, true),
        // The Pyth push feeds the authority configured for this vault.
        oracleA: pythPushFeedAccount(Buffer.from(vault.oracleFeedA).toString("hex")),
        oracleB: pythPushFeedAccount(Buffer.from(vault.oracleFeedB).toString("hex")),
      };
    }
    return this.program.methods
      .markLiquidityVault(bounds[0], bounds[1])
      .accountsPartial({ ...this.windowAccounts(vaultId), ...accounts })
      .instruction();
  }

  private async poolData(whirlpool: PublicKey): Promise<WhirlpoolData> {
    const market = await loadOrcaMarket(this.connection, this.wallet(), whirlpool);
    await market.pool.refreshData();
    return market.pool.getData();
  }

  private async balance(account: PublicKey): Promise<bigint> {
    try {
      return (await getAccount(this.connection, account)).amount;
    } catch {
      return 0n;
    }
  }

  /// Returns what the vault owes the pool, then deploys what the pool owes it and anything loose.
  async rebalanceVault(vaultId: number): Promise<string[]> {
    const vaultKey = this.vaultPda(vaultId);
    let vault = await this.program.account.liquidityVault.fetch(vaultKey);
    if (vault.position.equals(PublicKey.default)) return [];
    const pool = await this.poolData(vault.market);

    const marked = BigInt(vault.markedSqrtPrice.toString());
    if (marked === 0n) return [];
    // Nothing owed either way and nothing loose: nothing to move.
    {
      const ctx = this.context(vaultId, vault, pool);
      const loose = await ctx.loose();
      if (
        BigInt(vault.owedToPool.toString()) === 0n &&
        BigInt(vault.undeployed.toString()) === 0n &&
        loose.asset + ctx.otherValue(loose.other) < MIN_DEPLOY_UNITS
      ) {
        return [];
      }
    }
    const now = BigInt(pool.sqrtPrice.toString());
    const drift = now > marked ? now - marked : marked - now;
    if (drift * 10_000n > marked * DRIFT_LIMIT_BPS) {
      throw new Error("the pool has moved since the vault was marked; the next boundary re-marks it");
    }

    const ctx = this.context(vaultId, vault, pool);
    const signatures: string[] = [];

    const owed = BigInt(vault.owedToPool.toString());
    if (owed > 0n) {
      let loose = await ctx.loose();
      if (loose.asset < owed) {
        const position = (await buildWhirlpoolClient((await loadOrcaMarket(this.connection, this.wallet(), vault.market)).ctx)
          .getPosition(vault.position, IGNORE_CACHE)).getData();
        const liquidity = liquidityToReturn({
          owed,
          looseValue: loose.asset + ctx.otherValue(loose.other),
          positionValue: ctx.positionValue(BigInt(position.liquidity.toString())),
          positionLiquidity: BigInt(position.liquidity.toString()),
        });
        if (liquidity > 0n) {
          signatures.push(
            await this.send([
              await this.program.methods
                .vaultDecreaseLiquidity(new BN(liquidity.toString()), new BN(0), new BN(0))
                .accounts(ctx.positionAccounts)
                .instruction(),
            ])
          );
        }
        loose = await ctx.loose();
        if (loose.asset < owed && loose.other > 0n) {
          const wanted = ctx.assetInOther(((owed - loose.asset) * 10_150n) / 10_000n) + 1n;
          const amount = await ctx.affordableSwap(owed, loose, wanted < loose.other ? wanted : loose.other);
          if (amount > 0n) {
            signatures.push(await this.send([await ctx.swap(ctx.otherMint, amount)]));
            loose = await ctx.loose();
          }
        }
      }
      const push = loose.asset < owed ? loose.asset : owed;
      if (push > 0n) {
        signatures.push(
          await this.send([await this.program.methods.vaultPush(new BN(push.toString())).accounts(ctx.transferAccounts).instruction()])
        );
      }
      vault = await this.program.account.liquidityVault.fetch(vaultKey);
      if (BigInt(vault.owedToPool.toString()) > 0n) return signatures;
    }

    const undeployed = BigInt(vault.undeployed.toString());
    if (undeployed > 0n) {
      signatures.push(
        await this.send([
          await this.program.methods.vaultPull(new BN(undeployed.toString())).accounts(ctx.transferAccounts).instruction(),
        ])
      );
    }

    for (let round = 0; round < DEPLOY_ROUNDS; round++) {
      const fresh = await this.poolData(vault.market);
      const now = this.context(vaultId, vault, fresh);
      let loose = await now.loose();
      const looseValue = loose.asset + now.otherValue(loose.other);
      const deployedValue = BigInt(vault.deployed.toString());
      // Dust — against what the vault holds, or a floor for a vault holding little.
      if (looseValue * 10_000n <= deployedValue * LOOSE_DUST_BPS || looseValue < MIN_DEPLOY_UNITS) break;

      const split = splitForRange({
        looseAsset: loose.asset,
        looseOther: loose.other,
        ...now.unitAmounts(),
        otherValue: now.otherValue,
        assetInOther: now.assetInOther,
      });
      if (split && split.amount > 0n) {
        signatures.push(await this.send([await now.swap(split.assetToOther ? now.assetMint : now.otherMint, split.amount)]));
        loose = await now.loose();
      }
      const priced = await this.poolData(vault.market);
      const [a, b] = now.assetIsA ? [loose.asset, loose.other] : [loose.other, loose.asset];
      const liquidity = PoolUtil.estimateMaxLiquidityFromTokenAmounts(priced.sqrtPrice, vault.tickLower, vault.tickUpper, {
        tokenA: new BN(a.toString()),
        tokenB: new BN(b.toString()),
      })
        .muln(9_990)
        .divn(10_000);
      if (liquidity.lten(0)) break;
      signatures.push(
        await this.send([
          await this.program.methods
            .vaultIncreaseLiquidity(liquidity, new BN(a.toString()), new BN(b.toString()))
            .accounts(now.positionAccounts)
            .instruction(),
        ])
      );
    }
    return signatures;
  }

  /// Everything one rebalance needs about the vault and its pool.
  private context(vaultId: number, vault: any, pool: WhirlpoolData) {
    const vaultKey = this.vaultPda(vaultId);
    const assetIsA: boolean = vault.assetIsA;
    const assetMint = assetIsA ? pool.tokenMintA : pool.tokenMintB;
    const otherMint = assetIsA ? pool.tokenMintB : pool.tokenMintA;
    const sqrt = BigInt(pool.sqrtPrice.toString());
    const square = sqrt * sqrt;
    // price = √p² / 2^128 of B per A.
    const otherValue = (other: bigint) => (assetIsA ? (other * Q128) / square : (other * square) / Q128);
    const assetInOther = (asset: bigint) => (assetIsA ? (asset * square) / Q128 : (asset * Q128) / square);
    const tickArray = (tick: number) =>
      PDAUtil.getTickArrayFromTickIndex(tick, pool.tickSpacing, vault.market, ORCA_WHIRLPOOL_PROGRAM_ID).publicKey;
    const sqrtLower = PriceMath.tickIndexToSqrtPriceX64(vault.tickLower);
    const sqrtUpper = PriceMath.tickIndexToSqrtPriceX64(vault.tickUpper);
    const amounts = (liquidity: bigint) => {
      const { tokenA, tokenB } = PoolUtil.getTokenAmountsFromLiquidity(new BN(liquidity.toString()), pool.sqrtPrice, sqrtLower, sqrtUpper, false);
      const [a, b] = [BigInt(tokenA.toString()), BigInt(tokenB.toString())];
      return assetIsA ? { asset: a, other: b } : { asset: b, other: a };
    };
    const vaultAsset = getAssociatedTokenAddressSync(assetMint, vaultKey, true);
    const vaultOther = getAssociatedTokenAddressSync(otherMint, vaultKey, true);

    const positionAccounts = {
      operator: this.operator.publicKey,
      federationConfig: this.federationConfig,
      liquidityVault: vaultKey,
      whirlpool: vault.market,
      position: vault.position,
      positionTokenAccount: getAssociatedTokenAddressSync(vault.positionMint, vaultKey, true),
      vaultTokenA: getAssociatedTokenAddressSync(pool.tokenMintA, vaultKey, true),
      vaultTokenB: getAssociatedTokenAddressSync(pool.tokenMintB, vaultKey, true),
      poolVaultA: pool.tokenVaultA,
      poolVaultB: pool.tokenVaultB,
      tickArrayLower: tickArray(vault.tickLower),
      tickArrayUpper: tickArray(vault.tickUpper),
      whirlpoolProgram: ORCA_WHIRLPOOL_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
    };
    const transferAccounts = {
      operator: this.operator.publicKey,
      federationConfig: this.federationConfig,
      liquidityVault: vaultKey,
      splPoolAsset: this.assetPda("spl_pool_asset", vault.assetId),
      poolTokenVault: this.assetPda("spl_pool_asset_vault", vault.assetId),
      vaultAssetAccount: vaultAsset,
      tokenProgram: TOKEN_PROGRAM_ID,
    };

    return {
      assetIsA,
      assetMint,
      otherMint,
      otherValue,
      assetInOther,
      positionAccounts,
      transferAccounts,
      loose: async () => {
        const protocolA = BigInt(vault.protocolFeeA?.toString() ?? "0");
        const protocolB = BigInt(vault.protocolFeeB?.toString() ?? "0");
        const [protocolAsset, protocolOther] = assetIsA ? [protocolA, protocolB] : [protocolB, protocolA];
        const less = (held: bigint, kept: bigint) => (held > kept ? held - kept : 0n);
        return {
          asset: less(await this.balance(vaultAsset), protocolAsset),
          other: less(await this.balance(vaultOther), protocolOther),
        };
      },
      positionValue: (liquidity: bigint) => {
        const held = amounts(liquidity);
        return held.asset + otherValue(held.other);
      },
      /// What a fixed amount of liquidity holds of each side: the ratio the position takes at this price.
      unitAmounts: () => {
        const unit = amounts(1_000_000_000_000n);
        return { unitAsset: unit.asset, unitOther: unit.other };
      },
      affordableSwap: async (owed: bigint, loose: { asset: bigint; other: bigint }, amount: bigint): Promise<bigint> => {
        const market = await loadOrcaMarket(this.connection, this.wallet(), vault.market);
        const client = buildWhirlpoolClient(market.ctx);
        const liquidity = (await client.getPosition(vault.position, IGNORE_CACHE)).getData().liquidity;
        const floor = owed + owed / 10_000n + 1n;
        const covers = async (spend: bigint) => {
          const quote = await quoteOrcaSwap(market, otherMint, spend, false);
          const end = BigInt(quote.estimatedEndSqrtPrice.toString());
          const endSquare = end * end;
          const { tokenA, tokenB } = PoolUtil.getTokenAmountsFromLiquidity(liquidity, quote.estimatedEndSqrtPrice, sqrtLower, sqrtUpper, false);
          const [inA, inB] = [BigInt(tokenA.toString()), BigInt(tokenB.toString())];
          const asset = loose.asset + BigInt(quote.estimatedAmountOut.toString()) + (assetIsA ? inA : inB);
          const other = loose.other - spend + (assetIsA ? inB : inA);
          const value = asset + (assetIsA ? (other * Q128) / endSquare : (other * endSquare) / Q128);
          return value >= floor;
        };
        if (await covers(amount)) return amount;
        let [low, high] = [0n, amount];
        for (let step = 0; step < 14 && high - low > 1n; step++) {
          const middle = (low + high) / 2n;
          if (await covers(middle)) low = middle;
          else high = middle;
        }
        return low;
      },
      swap: async (inputMint: PublicKey, amount: bigint) => {
        const market = await loadOrcaMarket(this.connection, this.wallet(), vault.market);
        const quote = await quoteOrcaSwap(market, inputMint, amount, false);
        return this.program.methods
          .vaultSwap(new BN(amount.toString()), quote.otherAmountThreshold, quote.sqrtPriceLimit, quote.aToB)
          .accounts(positionAccounts)
          .remainingAccounts([
            { pubkey: quote.tickArray0, isSigner: false, isWritable: true },
            { pubkey: quote.tickArray1, isSigner: false, isWritable: true },
            { pubkey: quote.tickArray2, isSigner: false, isWritable: true },
            { pubkey: PDAUtil.getOracle(ORCA_WHIRLPOOL_PROGRAM_ID, vault.market).publicKey, isSigner: false, isWritable: true },
          ])
          .instruction();
      },
    };
  }
}
