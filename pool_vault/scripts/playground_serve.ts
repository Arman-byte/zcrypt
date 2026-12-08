// The playground's federation side (./scripts/playground.sh up).

import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
} from "@solana/spl-token";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import * as http from "http";
import { spawn, ChildProcess } from "child_process";
import * as os from "os";
import * as path from "path";
import { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { AssetLeafIndexer, MAX_PAGE_BYTES } from "../federation/leaf_indexer";
import { createLeafIndexerServer } from "../federation/leaf_indexer_server";
import { STOCK_TOPUP_MEMO } from "../federation/memo";
import { PythPushPriceFeed } from "../federation/prices";
import { cachedMarketSnapshots } from "../federation/markets";
import { confirmationRule } from "../federation/confirmations";
import { readPublicStatus, writePublicStatus } from "../federation/public_status";
import { Relayer } from "../federation/relayer";
import { createAnonymousRelayerServer } from "../federation/relayer_server";
import { NearRoute } from "../federation/near_route";
import { FakeOneClick, StandInZcash, createFakeOneClickServer } from "./fake_one_click";
import { DemoFaucet, DemoUsdcSender, createDemoFaucetServer } from "./demo_faucet";
import {
  OHTTP_GATEWAY_PATH,
  OHTTP_KEYS_PATH,
  createDevRelay,
  createOhttpGateway,
  upstreamTimeoutFor,
  deriveGatewayKeyConfig,
} from "../federation/ohttp_gateway";
import { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST } from "../federation/ohttp_targets";
import { FederationDeps, ZcashWallet, runOnce, withoutZcash } from "../federation/service";
import { AnchorSolanaActions, intentKeyFromRaw } from "../federation/solana";
import { VaultOpDecoys } from "../federation/vault_decoys";
import { AssetDecoys, CoverAsset, coverSizesFor, largestCommonSize, relayerProgram } from "../federation/asset_decoys";
import { commonSizeAtLeast, commonSizeUnits } from "./common_sizes";
import { CoverReturnPolicy } from "../federation/cover_return";
import { VaultCover } from "../federation/vault_cover";
import { closeDueWindows, closingState } from "../federation/vault_boundary";
import { provingLanes, reportProvingLoad } from "../federation/proving_load";
import { VaultChain } from "../federation/vault_chain";
import { PYTH_FEED_IDS } from "../federation/prices";
import { liquidityVaultPda } from "./vault_op";
import { ORCA_WHIRLPOOL_PROGRAM_ID, PDAUtil, TickUtil } from "@orca-so/whirlpools-sdk";
import { FederationState } from "../federation/state";
import { ZalletClient } from "../federation/zallet";
import { MARKETS, MINTS } from "./markets/addresses";
import { loadOrcaMarket, orcaSwap } from "./markets/orca";
import { sendAsWallet, sendBuilderAsWallet } from "./markets/send";
import {
  DEMO_FAUCET_PORT,
  INDEXER_PORT,
  MIN_CONFIRMATIONS,
  OHTTP_GATEWAY_PORT,
  OHTTP_RELAY_PORT,
  ONE_CLICK_PORT,
  RELAYER_PORT,
  SOLANA_RPC_URL,
  STAND_IN_STATE,
  Stack,
  TESTNET_FEDERATION_ACCOUNT,
  TESTNET_MIN_CONFIRMATIONS,
  TESTNET_NU7_ACTIVATION_HEIGHT,
  TESTNET_ONE_CLICK_ACCOUNT,
  TESTNET_USER_ZALLET,
  TESTNET_ZALLET,
  ASSETS,
  PLAYGROUND_VAULTS,
  ZCASH_BRIDGE_ON,
  ZCASH_NETWORK,
  loadIdl,
  loadKeypair,
  playgroundPath,
  saveKeypair,
  writeJson,
} from "./playground_common";
import { REGTEST_ENDPOINTS, RegtestZcash } from "./regtest_zcash";
import { UNCAPPED_TIER_LIMITS, programDataPda } from "./sol_pool";
import { poolAssetTreePda, poolAssetVaultPda, splPoolAssetPda } from "./join_split";
import { DEFAULT_DEPOSIT_FEE_BPS, DEFAULT_WITHDRAW_FEE_BPS } from "./pool_fees";
import { genX25519Keypair, rawX25519Pubkey } from "./stealth";

/// How often the federation runs.
const RUN_INTERVAL_MS = 3_000;
/// The Pyth feed a vault's marks are held to, by the side's mint.
const feedOf = (mint: PublicKey) => {
  const asset = mint.equals(MINTS.zec) ? "ZEC" : mint.equals(MINTS.wsol) ? "SOL" : mint.equals(MINTS.usdc) ? "USDC" : null;
  if (!asset) throw new Error(`no Pyth feed for mint ${mint.toBase58()}`);
  return PYTH_FEED_IDS[asset];
};
const STOCK_NOTE_ZAT = 50_000_000n;
const USER_MIN_ZAT = 100_000_000n;

const OPS_PER_WINDOW = Number(process.env.PLAYGROUND_OPS_PER_WINDOW ?? 2);
const WINDOW_MS = Number(process.env.PLAYGROUND_WINDOW_MS ?? 60_000);
/// Vault operations' window.
const VAULT_WITHDRAW_FEE_BPS = Number(process.env.PLAYGROUND_VAULT_WITHDRAW_FEE_BPS ?? 10);
/// The pool's own withdrawal fee on every asset; 0 turns it off.
const POOL_WITHDRAW_FEE_BPS = Number(process.env.PLAYGROUND_POOL_WITHDRAW_FEE_BPS ?? DEFAULT_WITHDRAW_FEE_BPS);
const VAULT_PERFORMANCE_FEE_BPS = Number(process.env.PLAYGROUND_VAULT_PERFORMANCE_FEE_BPS ?? 950);
const VAULT_OP_WINDOW_MS = Number(process.env.PLAYGROUND_VAULT_OP_WINDOW_MS ?? WINDOW_MS);
const COVER_ON = (process.env.PLAYGROUND_COVER ?? "on") !== "off";
const ROUNDING_ON = (process.env.PLAYGROUND_NET_ROUNDING ?? "on") !== "off";
const NET_STEP = BigInt(process.env.PLAYGROUND_NET_STEP_ZAT ?? 10_000_000);
const SOL_NET_STEP = BigInt(process.env.PLAYGROUND_SOL_NET_STEP_LAMPORTS ?? LAMPORTS_PER_SOL);
/// Each asset's rounding step in the playground, by asset id.
const NET_STEPS = new Map<number, bigint>([
  [ASSETS.zec.assetId, NET_STEP],
  [ASSETS.sol.assetId, SOL_NET_STEP],
]);
/// The rounded vaults on each asset, for sizing its float.
const vaultsOn = (assetId: number) => PLAYGROUND_VAULTS.filter((vault) => vault.asset.assetId === assetId).length;
/// How often a vault's window closes — the relayer seals it, the federation nets, moves and marks it.
const VAULT_WINDOW_MS = Number(process.env.PLAYGROUND_VAULT_WINDOW_MS ?? 60_000);
const fullCoverPerHour = (sizes: bigint[]): bigint => {
  const mean = sizes.reduce((sum, size) => sum + size, 0n) / BigInt(sizes.length);
  const slots = BigInt(Math.ceil((OPS_PER_WINDOW * 3_600_000) / WINDOW_MS));
  return mean * slots * 4n;
};
const COVER_FLOAT_NOTES = OPS_PER_WINDOW * 2;
const COVER_RETURN_SLOT_SECONDS = Number(process.env.PLAYGROUND_COVER_RETURN_SLOT_SECONDS ?? 30);
const TOKEN_DECIMALS: Record<string, number> = { ZEC: 8, SOL: 9, USDC: 6 };
const commonSizesOf = (label: string) => commonSizeUnits(label, TOKEN_DECIMALS[label]);
const EXIT_SETTLE_DELAY_SECONDS = Number(process.env.PLAYGROUND_EXIT_SETTLE_DELAY_SECONDS ?? 120);
const PRODUCTION_PROCESSES = process.env.PLAYGROUND_PROCESSES === "prod";

const NEAR_ON = (process.env.PLAYGROUND_NEAR ?? "on") !== "off";
/// app/src/playground.ts's NO_ZCASH_TEST_ADDRESS: a ZIP 316 test-vector Orchard address.
const NO_ZCASH_TEST_ADDRESS =
  "u1ddnjsdcpm36r6aq79n3s68shjweksnmwtdltrh046s8m6xcws9ygyawalxx8n6hg6vegk0wh8zjnafxgh6msppjsljvyt0ynece3lvm0";
/// The fork copies Pyth's accounts once and nothing updates them: room for a week-long demo.
const PRICE_MAX_AGE_SECONDS = 10 * 24 * 60 * 60;
const NEAR_TREASURY_SOL = Number(process.env.PLAYGROUND_NEAR_TREASURY_SOL ?? 15);
const DEMO_USDC_REFILL_SOL = 5;
const STAND_IN_CONFIRMATIONS = Number(process.env.PLAYGROUND_STAND_IN_CONFIRMATIONS ?? 3);

const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const walletPath = process.env.ANCHOR_WALLET ?? path.join(os.homedir(), ".config", "solana", "id.json");
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(walletPath, "utf8"))));
  const connection = new Connection(SOLANA_RPC_URL, "confirmed");
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(payer), { commitment: "confirmed" });
  const program = new anchor.Program<SolZcashBridge>(loadIdl(), provider);

  const authority = Keypair.generate();
  const operator = Keypair.generate();
  const relayerKey = Keypair.generate();
  const trader = Keypair.generate();
  saveKeypair("trader", trader);
  // The person at the keyboard.
  const user = loadKeypair("user") ?? Keypair.generate();
  saveKeypair("user", user);
  const compliance = genX25519Keypair();
  const complianceRawPub = rawX25519Pubkey(compliance.publicKey);
  const complianceRawPriv = (compliance.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).subarray(-32);

  log("Solana: funding the federation, the relayer and a trader, and creating the pool");
  const airdrop = async (to: PublicKey, sol: number) =>
    connection.confirmTransaction(await connection.requestAirdrop(to, sol * LAMPORTS_PER_SOL), "confirmed");
  await airdrop(user.publicKey, 10);
  await airdrop(operator.publicKey, 50);
  // The relayer pays every operation's fees and fronts its rent, and buys its own decoy float below.
  await airdrop(relayerKey.publicKey, COVER_ON ? 800 : 100);
  await airdrop(trader.publicKey, 100);

  const federationConfig = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], program.programId)[0];
  await program.methods
    .initializeFederation(authority.publicKey, operator.publicKey, [...complianceRawPub])
    .accounts({
      payer: payer.publicKey,
      federationConfig,
      program: program.programId,
      programData: programDataPda(program.programId),
      systemProgram: SystemProgram.programId,
    } as any)
    .rpc();
  const authorityAccounts = { payer: payer.publicKey, federationConfig, authority: authority.publicKey };
  // The pool: ZEC, SOL and USDC.
  for (const [asset, mint] of [
    [ASSETS.zec, MINTS.zec],
    [ASSETS.sol, MINTS.wsol],
    [ASSETS.usdc, MINTS.usdc],
  ] as const) {
    await program.methods
      .createSplPoolAsset(asset.assetId, UNCAPPED_TIER_LIMITS)
      .accounts({
        ...authorityAccounts,
        mint,
        splPoolAsset: splPoolAssetPda(program.programId, asset.assetId),
        poolAssetTree: poolAssetTreePda(program.programId, asset.assetId),
        poolTokenVault: poolAssetVaultPda(program.programId, asset.assetId),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([authority])
      .rpc();
    // The launch rate (pool_fees.ts), so the demo charges what mainnet will.
    await program.methods
      .setPoolAssetFees(asset.assetId, DEFAULT_DEPOSIT_FEE_BPS, POOL_WITHDRAW_FEE_BPS)
      .accounts({
        authority: authority.publicKey,
        federationConfig,
        splPoolAsset: splPoolAssetPda(program.programId, asset.assetId),
        feeTreasury: null,
      } as any)
      .signers([authority])
      .rpc();
  }

  // The federation's Solana stock, and the trader's ZEC, bought on the real ZEC/SOL pool.
  for (const [wallet, sol] of [
    // The federation's stock funds every Zcash deposit's note.
    [operator, 20],
    [trader, 30],
    [relayerKey, 10],
    // So "Deposit → From Solana" has wrapped ZEC to offer as well as SOL.
    [user, 2],
  ] as const) {
    const signer = new anchor.Wallet(wallet);
    const market = await loadOrcaMarket(connection, signer, MARKETS.orca.zecSol);
    await sendBuilderAsWallet(connection, signer, await orcaSwap(market, MINTS.wsol, BigInt(sol * LAMPORTS_PER_SOL)));
  }
  await getOrCreateAssociatedTokenAccount(connection, payer, MINTS.usdc, operator.publicKey);

  // The user's USDC, so every asset on the Solana deposit page is usable.
  {
    const signer = new anchor.Wallet(user);
    const usdcMarket = await loadOrcaMarket(connection, signer, MARKETS.orca.solUsdc);
    await sendBuilderAsWallet(connection, signer, await orcaSwap(usdcMarket, MINTS.wsol, BigInt(LAMPORTS_PER_SOL)));
  }

  {
    const signer = new anchor.Wallet(relayerKey);
    const usdcMarket = await loadOrcaMarket(connection, signer, MARKETS.orca.solUsdc);
    await sendBuilderAsWallet(connection, signer, await orcaSwap(usdcMarket, MINTS.wsol, BigInt(LAMPORTS_PER_SOL)));
    if (COVER_ON) {
      await sendBuilderAsWallet(connection, signer, await orcaSwap(usdcMarket, MINTS.wsol, 200n * BigInt(LAMPORTS_PER_SOL)));
      const zecMarket = await loadOrcaMarket(connection, signer, MARKETS.orca.zecSol);
      await sendBuilderAsWallet(connection, signer, await orcaSwap(zecMarket, MINTS.wsol, 130n * BigInt(LAMPORTS_PER_SOL)));
    }
    if (ROUNDING_ON) {
      // The rounding float: value for both vaults to round with.
      const zecMarket = await loadOrcaMarket(connection, signer, MARKETS.orca.zecSol);
      await sendBuilderAsWallet(connection, signer, await orcaSwap(zecMarket, MINTS.wsol, 20n * BigInt(LAMPORTS_PER_SOL)));
    }
    const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, relayerKey.publicKey);
    // Four 10 SOL float notes and the covers out before returns land.
    const coverSol = COVER_ON ? 150n * BigInt(LAMPORTS_PER_SOL) : 0n;
    // The SOL vaults' rounding float: six steps a vault, and a step to spare.
    const roundingSol = ROUNDING_ON ? SOL_NET_STEP * BigInt(6 * vaultsOn(ASSETS.sol.assetId) + 1) : 0n;
    const wrapLamports = coverSol + roundingSol;
    const wrap = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(relayerKey.publicKey, wsol, relayerKey.publicKey, NATIVE_MINT),
      SystemProgram.transfer({ fromPubkey: relayerKey.publicKey, toPubkey: wsol, lamports: Number(wrapLamports) }),
      createSyncNativeInstruction(wsol)
    );
    await sendAsWallet(connection, signer, wrap);
  }

  let oneClick: FakeOneClick | null = null;
  let standIn: StandInZcash | undefined;
  if (NEAR_ON) {
    const treasury = Keypair.generate();
    await airdrop(treasury.publicKey, NEAR_TREASURY_SOL + 5);
    const signer = new anchor.Wallet(treasury);
    const market = await loadOrcaMarket(connection, signer, MARKETS.orca.zecSol);
    await sendBuilderAsWallet(connection, signer, await orcaSwap(market, MINTS.wsol, BigInt(NEAR_TREASURY_SOL * LAMPORTS_PER_SOL)));
    standIn = ZCASH_NETWORK === "testnet" && !ZCASH_BRIDGE_ON ? await standInZcash() : undefined;
    oneClick = new FakeOneClick({ connection, treasury, zecMint: MINTS.zec, zcash: standIn, statePath: STAND_IN_STATE, log });
    await listenOn(createFakeOneClickServer(oneClick), ONE_CLICK_PORT);
    log(`NEAR: ${standIn ? "1Click stand-in, on Zcash testnet," : "fake 1Click"} on ${ONE_CLICK_PORT}, signing as ${oneClick.managerPubkey}`);
    const usdc = demoUsdcFloat(connection, airdrop);
    // With no Zcash wallet, the fake 1Click accepts any unified address: hand out the app's test one.
    const zcashAddress = standIn?.payer?.fromAddress ?? (ZCASH_NETWORK === "off" ? NO_ZCASH_TEST_ADDRESS : null);
    const faucet = new DemoFaucet({ oneClick, connection, zcashAddress, usdc, log });
    await listenOn(createDemoFaucetServer(faucet, { trustProxy: true }), DEMO_FAUCET_PORT);
    log(`Demo faucet on ${DEMO_FAUCET_PORT}: test ZEC sent for testers, SOL and USDC for the page's demo wallet`);
  }
  const nearStack = oneClick
    ? { oneClickUrl: `http://127.0.0.1:${ONE_CLICK_PORT}`, oneClickManagerPubkey: oneClick.managerPubkey }
    : {};

  const zcash =
    !ZCASH_BRIDGE_ON ? noZcash(standIn?.payer?.fromAddress ?? null) : ZCASH_NETWORK === "testnet" ? await testnetZcash() : await regtestZcash();

  const statusFile = playgroundPath("federation-status.json");
  const ASSET_IDS = Object.values(ASSETS).map((asset) => asset.assetId);
  const submission = {
    assets: ASSET_IDS,
    opsPerWindow: OPS_PER_WINDOW,
    windowMs: WINDOW_MS,
    log,
  };
  for (const { vaultId, whirlpool, pair, asset } of PLAYGROUND_VAULTS) {
    const liquidityVault = liquidityVaultPda(program.programId, vaultId);
    const market = await loadOrcaMarket(connection, new anchor.Wallet(operator) as any, whirlpool);
    const data = market.pool.getData();
    const spacing = data.tickSpacing;
    const tickLower = TickUtil.getInitializableTickIndex(data.tickCurrentIndex - 20 * spacing, spacing);
    const tickUpper = TickUtil.getInitializableTickIndex(data.tickCurrentIndex + 20 * spacing, spacing);
    await program.methods
      .createLiquidityVault(vaultId, 0, whirlpool, tickLower, tickUpper)
      .accounts({ ...authorityAccounts, splPoolAsset: splPoolAssetPda(program.programId, asset.assetId), liquidityVault, systemProgram: SystemProgram.programId } as any)
      .signers([authority])
      .rpc();
    const [feedA, feedB] = [feedOf(data.tokenMintA), feedOf(data.tokenMintB)];
    await program.methods
      .setVaultOracle([...Buffer.from(feedA, "hex")], [...Buffer.from(feedB, "hex")], PRICE_MAX_AGE_SECONDS, 150, 100)
      .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
      .signers([authority])
      .rpc();
    await program.methods
      .setVaultFees(
        Math.max(VAULT_WITHDRAW_FEE_BPS, Math.ceil(data.feeRate / 100)),
        VAULT_PERFORMANCE_FEE_BPS,
        authority.publicKey
      )
      .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
      .signers([authority])
      .rpc();
    const positionMint = Keypair.generate();
    await program.methods
      .openVaultPosition()
      .accounts({
        operator: operator.publicKey,
        federationConfig,
        liquidityVault,
        splPoolAsset: splPoolAssetPda(program.programId, asset.assetId),
        whirlpool,
        positionMint: positionMint.publicKey,
        position: PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, positionMint.publicKey).publicKey,
        positionTokenAccount: getAssociatedTokenAddressSync(positionMint.publicKey, liquidityVault, true),
        mintA: data.tokenMintA,
        mintB: data.tokenMintB,
        vaultTokenA: getAssociatedTokenAddressSync(data.tokenMintA, liquidityVault, true),
        vaultTokenB: getAssociatedTokenAddressSync(data.tokenMintB, liquidityVault, true),
        whirlpoolProgram: ORCA_WHIRLPOOL_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([operator, positionMint])
      .rpc();
    log(`vault ${vaultId}: Orca ${pair}, ticks ${tickLower} to ${tickUpper}, position open, marks held to Pyth`);
  }

  const assetFees = new Map(Object.values(ASSETS).map((asset) => [asset.assetId, asset.minFee]));
  const minFee = (id: number) => assetFees.get(id) ?? 0n;

  if (PRODUCTION_PROCESSES) {
    return runProductionProcesses({
      connection,
      program,
      operator,
      relayerKey,
      trader,
      complianceRawPub,
      complianceRawPriv,
      zcash,
      assetIds: submission.assets,
      minFee,
      nearStack,
    });
  }

  const assetIndexer = new AssetLeafIndexer(connection, program.programId, { refreshIntervalMs: 1_000 });
  const indexerServer = createLeafIndexerServer(assetIndexer, { log });
  await new Promise<void>((resolve) => indexerServer.listen(INDEXER_PORT, "127.0.0.1", resolve));

  const relayer = Relayer.create({
    connection,
    wallet: relayerKey,
    minFee,
    submission,
    vaultOps: {
      operator,
      intentKey: intentKeyFromRaw(complianceRawPriv),
      submission: {
        vaults: PLAYGROUND_VAULTS.map((vault) => vault.vaultId),
        opsPerWindow: OPS_PER_WINDOW,
        windowMs: VAULT_OP_WINDOW_MS,
        decoys: VaultOpDecoys.create({ connection, submitter: operator.publicKey, intentPubkeyRaw: complianceRawPub }),
        log,
      },
    },
    // Every asset the submitter runs windows on, so the app can read each one's fee.
    feeAssets: submission.assets,
  });
  log(
    `relayer: ${OPS_PER_WINDOW} operation(s) per ${WINDOW_MS / 1000}s window on every asset and ` +
      `${VAULT_OP_WINDOW_MS / 1000}s on the vaults`
  );
  let coverReturn: CoverReturnPolicy | undefined;
  if (COVER_ON) {
    const sizes = await coverSizesFor(program, ASSET_IDS);
    const assets: (CoverAsset & { floatNotes: number })[] = [];
    for (const assetId of ASSET_IDS) {
      const known = sizes.get(assetId);
      if (!known || typeof known === "string") log(`asset ${assetId}: no cover — ${known ?? "unknown asset"}`);
      else assets.push({ assetId, sizes: known.sizes, coverPerHour: fullCoverPerHour(known.sizes), floatNotes: COVER_FLOAT_NOTES });
    }
    const cover = AssetDecoys.create({ connection, wallet: relayerKey, leaves: assetIndexer, assets, fee: minFee, windowMs: WINDOW_MS, log });
    coverReturn = {
      relayer: relayerKey.publicKey.toBase58(),
      units: new Map(assets.map((asset) => [asset.assetId, largestCommonSize(asset.sizes)])),
      slotSeconds: COVER_RETURN_SLOT_SECONDS,
    };
    relayer.attachAssetDecoys(cover);
    const maintain = async () => {
      for (const asset of assets) {
        const noteValue = largestCommonSize(asset.sizes);
        await cover.maintain(asset.assetId, { notes: asset.floatNotes, noteValue }).catch((err) => {
          log(`asset ${asset.assetId}: cover float upkeep failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    };
    log(
      `relayer: exit-shaped cover on the assets, buying its float (${assets.map((a) => `${a.floatNotes} for ${a.assetId}`).join(", ")}; ` +
        `${assets.map((a) => `${a.assetId} ${a.coverPerHour}/h`).join(", ")})`
    );
    await maintain();
    // Every window: full-slot cover spends about a float note a window.
    let upkeep = false;
    setInterval(() => {
      if (upkeep) return;
      upkeep = true;
      void maintain().finally(() => (upkeep = false));
    }, WINDOW_MS).unref();
  }
  if (ROUNDING_ON) {
    const rounding = new VaultCover({
      program: relayerProgram(connection, relayerKey),
      wallet: relayerKey,
      operator: operator.publicKey,
      compliancePublicKey: complianceRawPub,
      leaves: assetIndexer,
      vaults: PLAYGROUND_VAULTS.map(({ vaultId, asset }) => ({ vaultId, assetId: asset.assetId, step: NET_STEPS.get(asset.assetId)! })),
      log,
    });
    const floatSizes = await coverSizesFor(program, [...NET_STEPS.keys()]);
    const sizesOf = (assetId: number) => {
      const known = floatSizes.get(assetId);
      return known && typeof known !== "string" ? known.sizes : [];
    };
    const upkeep = async () => {
      for (const [assetId, step] of NET_STEPS) {
        if (vaultsOn(assetId) === 0) continue;
        await rounding.maintain(assetId, { minValue: 6n * step * BigInt(vaultsOn(assetId)), noteValue: commonSizeAtLeast(sizesOf(assetId), 4n * step) });
      }
    };
    log(`relayer: rounding every vault's net (ZEC vaults to ${NET_STEP} zat, SOL vaults to ${SOL_NET_STEP} lamports), buying its float`);
    await upkeep();
    setInterval(() => void upkeep().catch(() => undefined), VAULT_WINDOW_MS * 10).unref();
    const chain = new VaultChain(connection, program, operator, intentKeyFromRaw(complianceRawPriv));
    const state = closingState();
    setInterval(() => {
      void closeDueWindows({ relayer, chain, cover: rounding, windowMs: VAULT_WINDOW_MS, now: Date.now, log, state }).catch(
        (err) => log(`vault boundary: ${err instanceof Error ? err.message : String(err)}`)
      );
    }, 2_000).unref();
  }
  await reportProvingLoad({
    lanes: [
      ...provingLanes({
        coveredAssets: COVER_ON ? ASSET_IDS : [],
        vaults: [],
        opsPerWindow: OPS_PER_WINDOW,
        windowMs: WINDOW_MS,
      }),
      ...provingLanes({
        coveredAssets: [],
        vaults: PLAYGROUND_VAULTS.map((vault) => vault.vaultId),
        opsPerWindow: OPS_PER_WINDOW,
        windowMs: VAULT_OP_WINDOW_MS,
      }),
    ],
    log,
  });
  relayer.startSubmitting();
  // As federation/serve.ts runs it with NEAR_ROUTE=on, against the fake.
  let near: NearRoute | undefined;
  if (oneClick) {
    near = new NearRoute({
      connection,
      wallet: relayerKey,
      programId: program.programId,
      zecMint: MINTS.zec,
      zecAssetId: ASSETS.zec.assetId,
      oneClickUrl: nearStack.oneClickUrl,
    });
    await near.ensureFeeAccount();
    await near.ensureLookupTable();
    log(`NEAR route on: shield fee ${near.shieldFeeZat} zat to ${near.feeAccount.toBase58()}`);
  }
  const relayerServer = createAnonymousRelayerServer(relayer, {
    log,
    federationStatus: () => readPublicStatus(statusFile, { maxAgeSeconds: 120, nowSeconds: Math.floor(Date.now() / 1000) }),
    near,
  });
  await new Promise<void>((resolve) => relayerServer.listen(RELAYER_PORT, "127.0.0.1", resolve));

  const { ohttpKeysHex, close: closeOhttp } = await serveOhttp(log);

  let previousRun = new Set<string>();
  let thisRun = new Set<string>();
  const deps: FederationDeps = {
    zcash: zcash.wallet,
    solana: AnchorSolanaActions.create({
      connection,
      wallet: operator,
      complianceKeyRaw: complianceRawPriv,
      zecMint: MINTS.zec,
      usdcMint: MINTS.usdc,
      swapSlippageBps: 50,
    }),
    // The fork copies Pyth's accounts once, so their age is bounded loosely.
    prices: new PythPushPriceFeed(connection, { maxAgeSeconds: PRICE_MAX_AGE_SECONDS, maxConfidenceBps: 100 }),
    // On testnet the federation's Zallet account outlives `playground.sh up`, which wipes .playground.
    state: new FederationState(
      ZCASH_NETWORK === "testnet" && ZCASH_BRIDGE_ON
        ? path.join(__dirname, "..", ".zcash_regtest", "testnet-federation-state.json")
        : playgroundPath("federation-state.json")
    ),
    // run.ts's defaults.
    config: {
      zcashBridge: ZCASH_BRIDGE_ON,
      zcashAccountUuid: zcash.federationAccount,
      zcashShieldedAddress: zcash.federationAddress,
      fees: { baseFeeBps: 50, maxAdjustBps: 75, stepBps: 25, minFeeBps: -25, targetSolanaShare: 0.5, graceMs: 600_000 },
      zcashTxFeeZat: 20_000,
      minConfirmations: zcash.minConfirmations,
      ...(zcash.nu7ActivationHeight !== null ? { nu7ActivationHeight: zcash.nu7ActivationHeight } : {}),
      maxPriceDeviationBps: 300,
      vaultWindowMs: VAULT_WINDOW_MS,
      vaultSealedByRelayer: ROUNDING_ON,
      exitSettleDelaySeconds: EXIT_SETTLE_DELAY_SECONDS,
      ...(coverReturn ? { coverReturn } : {}),
    },
    log: (message) => {
      thisRun.add(message);
      if (!previousRun.has(message)) log(`[federation] ${message}`);
    },
    publishStatus: (status) => writePublicStatus(statusFile, status),
    markets: cachedMarketSnapshots(connection, { log }),
  };

  const stack: Stack = {
    programId: program.programId.toBase58(),
    operator: operator.publicKey.toBase58(),
    relayer: relayerKey.publicKey.toBase58(),
    trader: trader.publicKey.toBase58(),
    complianceRawPubHex: complianceRawPub.toString("hex"),
    zcashNetwork: ZCASH_NETWORK,
    zcashBridge: ZCASH_BRIDGE_ON,
    minConfirmations: zcash.fundedAtConfirmations,
    federationAccount: zcash.federationAccount,
    federationAddress: zcash.federationAddress,
    userAccount: zcash.userAccount,
    userAddress: zcash.userAddress,
    relayerUrl: `http://127.0.0.1:${RELAYER_PORT}`,
    indexerUrl: `http://127.0.0.1:${INDEXER_PORT}`,
    ohttpRelayUrl: `http://127.0.0.1:${OHTTP_RELAY_PORT}`,
    ohttpKeysHex,
    ...nearStack,
  };

  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));
  let announced = false;
  while (!stopping) {
    let zcashHeight: number | null = null;
    try {
      // Inside the try: a testnet wallet that blips shouldn't end the session.
      zcashHeight = await zcash.height();
      await runOnce(deps);
    } catch (err) {
      log(`[federation] run failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    previousRun = thisRun;
    thisRun = new Set();
    writeJson("run.json", { zcashHeight, finishedAt: Date.now() });
    if (!announced) {
      // Written after the first run, so the federation has published its fees.
      writeJson("stack.json", stack);
      log("ready");
      announced = true;
    }
    await sleep(RUN_INTERVAL_MS);
  }
  indexerServer.close();
  relayerServer.close();
  closeOhttp();
  process.exit(0);
}

function demoUsdcFloat(connection: Connection, airdrop: (to: PublicKey, sol: number) => Promise<unknown>): DemoUsdcSender {
  const float = Keypair.generate();
  const wallet = new anchor.Wallet(float);
  const account = getAssociatedTokenAddressSync(MINTS.usdc, float.publicKey);
  const send = async (to: PublicKey, units: bigint) => {
    const held = await connection
      .getTokenAccountBalance(account, "confirmed")
      .then((balance) => BigInt(balance.value.amount), () => 0n);
    if (held < units) {
      // A SOL to spare pays the fees and the token accounts it makes.
      await airdrop(float.publicKey, DEMO_USDC_REFILL_SOL + 1);
      const market = await loadOrcaMarket(connection, wallet, MARKETS.orca.solUsdc);
      await sendBuilderAsWallet(connection, wallet, await orcaSwap(market, MINTS.wsol, BigInt(DEMO_USDC_REFILL_SOL * LAMPORTS_PER_SOL)));
    }
    const recipient = getAssociatedTokenAddressSync(MINTS.usdc, to, true);
    return sendAsWallet(
      connection,
      wallet,
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(float.publicKey, recipient, to, MINTS.usdc),
        createTransferCheckedInstruction(account, MINTS.usdc, recipient, float.publicKey, units, 6)
      )
    );
  };
  let queue: Promise<unknown> = Promise.resolve();
  return (to, units) => {
    const next = queue.then(() => send(to, units));
    queue = next.catch(() => undefined);
    return next;
  };
}

async function runProductionProcesses(args: {
  connection: Connection;
  program: anchor.Program<SolZcashBridge>;
  operator: Keypair;
  relayerKey: Keypair;
  trader: Keypair;
  complianceRawPub: Buffer;
  complianceRawPriv: Buffer;
  zcash: ZcashSide;
  assetIds: number[];
  minFee: (id: number) => bigint;
  nearStack: { oneClickUrl?: string; oneClickManagerPubkey?: string };
}): Promise<void> {
  const { operator, relayerKey, zcash } = args;
  saveKeypair("operator", operator);
  saveKeypair("relayer", relayerKey);
  const statusFile = playgroundPath("federation-status.json");
  const json = (entries: [number, bigint][]) => JSON.stringify(Object.fromEntries(entries.map(([id, v]) => [String(id), v.toString()])));
  const covered = [ASSETS.sol, ASSETS.usdc];
  const shared = {
    SOLANA_RPC_URL,
    FEDERATION_COMPLIANCE_PRIVATE_KEY_HEX: args.complianceRawPriv.toString("hex"),
    FEDERATION_STATUS_FILE: statusFile,
    VAULT_WINDOW_MS: String(VAULT_WINDOW_MS),
    VAULT_NET_STEP: ROUNDING_ON ? json([...NET_STEPS]) : "off",
  };
  const serveEnv = {
    ...shared,
    RELAYER_KEYPAIR: playgroundPath("keys/relayer.json"),
    VAULT_OPERATOR_KEYPAIR: playgroundPath("keys/operator.json"),
    RELAYER_PORT: String(RELAYER_PORT),
    INDEXER_PORT: String(INDEXER_PORT),
    OHTTP_GATEWAY_PORT: String(OHTTP_GATEWAY_PORT),
    OHTTP_SECRET_FILE: playgroundPath("ohttp-secret.hex"),
    // This chain's indexer and lookup table, wiped with the rest of .playground.
    LEAF_INDEX_DIR: playgroundPath("leaf-index"),
    NEAR_LOOKUP_TABLE_FILE: playgroundPath("near-lookup-table.json"),
    INDEXER_REFRESH_MS: "1000",
    INDEXER_CACHE_SECONDS: "1",
    RELAYER_OPS_PER_WINDOW: String(OPS_PER_WINDOW),
    RELAYER_WINDOW_MS: String(WINDOW_MS),
    RELAYER_ASSETS: args.assetIds.join(","),
    RELAYER_MIN_FEE: json(args.assetIds.map((id) => [id, args.minFee(id)])),
    ...(COVER_ON
      ? {
          RELAYER_COVER_PER_HOUR: json(covered.map((asset) => [asset.assetId, fullCoverPerHour(commonSizesOf(asset.label))])),
          RELAYER_COVER_FLOAT_NOTES: String(COVER_FLOAT_NOTES),
          RELAYER_COVER_NOTE_MULTIPLE: "1",
        }
      : {}),
    RELAYER_ROUNDING_CARRY_FILE: playgroundPath("relayer-rounding-carry.json"),
    ALLOWED_ORIGIN: "http://localhost:5173",
    ...(args.nearStack.oneClickUrl ? { NEAR_ROUTE: "on", ONE_CLICK_URL: args.nearStack.oneClickUrl } : {}),
  };
  const runEnv = {
    ...shared,
    FEDERATION_KEYPAIR: playgroundPath("keys/operator.json"),
    FEDERATION_STATE_FILE: playgroundPath("federation-state.json"),
    ...(!ZCASH_BRIDGE_ON
      ? { ZCASH_BRIDGE: "off" }
      : {
          ZALLET_RPC_URL: ZCASH_NETWORK === "testnet" ? TESTNET_ZALLET.url : REGTEST_ENDPOINTS.zallet,
          ZALLET_RPC_USER: ZCASH_NETWORK === "testnet" ? TESTNET_ZALLET.user : "zebra",
          ZALLET_RPC_PASSWORD: ZCASH_NETWORK === "testnet" ? TESTNET_ZALLET.password : "zebra",
          ZCASH_ACCOUNT_UUID: zcash.federationAccount,
          ZCASH_SHIELDED_ADDRESS: zcash.federationAddress,
          MIN_CONFIRMATIONS: String(zcash.minConfirmations),
          ZCASH_NU7_ACTIVATION_HEIGHT: zcash.nu7ActivationHeight !== null ? String(zcash.nu7ActivationHeight) : "none",
        }),
    POLL_INTERVAL_MS: String(RUN_INTERVAL_MS),
    // The fork copies Pyth's accounts once and nothing updates them.
    PRICE_MAX_AGE_SECONDS: String(PRICE_MAX_AGE_SECONDS),
    EXIT_SETTLE_DELAY_SECONDS: String(EXIT_SETTLE_DELAY_SECONDS),
    ...(COVER_ON
      ? {
          COVER_RETURN_TO: relayerKey.publicKey.toBase58(),
          // One float note a return, as the in-process loop and a deployment do.
          COVER_RETURN_UNITS: json(covered.map((asset) => [asset.assetId, largestCommonSize(commonSizesOf(asset.label))])),
          COVER_RETURN_SLOT_SECONDS: String(COVER_RETURN_SLOT_SECONDS),
        }
      : {}),
    PUBLISH_MARKETS: "1",
  };

  const children: ChildProcess[] = [];
  const start = (name: string, entry: string, env: Record<string, string>) => {
    const child = spawn(process.execPath, ["./node_modules/.bin/ts-node", "-T", "-P", "tsconfig.json", entry], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout!, child.stderr!]) {
      let buffered = "";
      stream.on("data", (chunk: Buffer) => {
        buffered += chunk.toString();
        const lines = buffered.split("\n");
        buffered = lines.pop()!;
        for (const line of lines) if (line.trim()) console.log(`[${name}] ${line}`);
      });
    }
    child.on("exit", (code, signal) => {
      if (stopping) return;
      log(`${name} exited (${signal ?? code}) — stopping the playground`);
      void stop(1);
    });
    children.push(child);
  };
  let stopping = false;
  const stop = async (code: number) => {
    stopping = true;
    for (const child of children) if (child.exitCode === null) child.kill("SIGINT");
    const deadline = Date.now() + 8_000;
    while (children.some((child) => child.exitCode === null && child.signalCode === null) && Date.now() < deadline) await sleep(200);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    process.exit(code);
  };
  // run.ts first: it writes the published status serve.ts serves.
  log("starting federation/run.ts and federation/serve.ts as separate processes, configured by env alone");
  start("run", "federation/run.ts", runEnv);
  start("serve", "federation/serve.ts", serveEnv);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop(0));

  // Ready once the relayer answers with the federation's status in it.
  for (;;) {
    try {
      const info = (await (await fetch(`http://127.0.0.1:${RELAYER_PORT}/v1/info`)).json()) as { federation?: unknown };
      if (info.federation) break;
    } catch {}
    await sleep(2_000);
  }
  const relay = createDevRelay(`http://127.0.0.1:${OHTTP_GATEWAY_PORT}${OHTTP_GATEWAY_PATH}`);
  await listenOn(relay, OHTTP_RELAY_PORT);
  const published = await fetch(`http://127.0.0.1:${OHTTP_GATEWAY_PORT}${OHTTP_KEYS_PATH}`);
  const ohttpKeysHex = Buffer.from(await published.arrayBuffer()).toString("hex");

  const stack: Stack = {
    programId: args.program.programId.toBase58(),
    operator: operator.publicKey.toBase58(),
    relayer: relayerKey.publicKey.toBase58(),
    trader: args.trader.publicKey.toBase58(),
    complianceRawPubHex: args.complianceRawPub.toString("hex"),
    zcashNetwork: ZCASH_NETWORK,
    zcashBridge: ZCASH_BRIDGE_ON,
    minConfirmations: zcash.fundedAtConfirmations,
    federationAccount: zcash.federationAccount,
    federationAddress: zcash.federationAddress,
    userAccount: zcash.userAccount,
    userAddress: zcash.userAddress,
    relayerUrl: `http://127.0.0.1:${RELAYER_PORT}`,
    indexerUrl: `http://127.0.0.1:${INDEXER_PORT}`,
    ohttpRelayUrl: `http://127.0.0.1:${OHTTP_RELAY_PORT}`,
    ohttpKeysHex,
    ...args.nearStack,
  };
  writeJson("stack.json", stack);
  log("ready (production processes)");
  await new Promise(() => undefined);
}

/// The OHTTP gateway and its dev relay.
async function serveOhttp(log: (message: string) => void): Promise<{ ohttpKeysHex: string; close: () => void }> {
  const secretFile = playgroundPath("ohttp-secret.hex");
  if (!existsSync(secretFile)) {
    writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  chmodSync(secretFile, 0o600);
  const secret = Uint8Array.from(Buffer.from(readFileSync(secretFile, "utf8").trim(), "hex"));

  const gateway = await createOhttpGateway({
    keyConfig: await deriveGatewayKeyConfig(secret),
    targets: {
      [RELAYER_TARGET_HOST]: `http://127.0.0.1:${RELAYER_PORT}`,
      [INDEXER_TARGET_HOST]: `http://127.0.0.1:${INDEXER_PORT}`,
    },
    // As federation/serve.ts sizes it: big enough for a whole leaf page.
    maxMessageBytes: MAX_PAGE_BYTES,
    upstreamTimeoutMs: upstreamTimeoutFor(Math.max(WINDOW_MS, VAULT_OP_WINDOW_MS, VAULT_WINDOW_MS)),
    log,
  });
  await listenOn(gateway, OHTTP_GATEWAY_PORT);

  const relay = createDevRelay(`http://127.0.0.1:${OHTTP_GATEWAY_PORT}${OHTTP_GATEWAY_PATH}`);
  await listenOn(relay, OHTTP_RELAY_PORT);

  const published = await fetch(`http://127.0.0.1:${OHTTP_GATEWAY_PORT}${OHTTP_KEYS_PATH}`);
  if (!published.ok) throw new Error(`the ohttp gateway didn't publish its keys (HTTP ${published.status})`);
  const ohttpKeysHex = Buffer.from(await published.arrayBuffer()).toString("hex");
  log(`ohttp: gateway on ${OHTTP_GATEWAY_PORT}, dev relay on ${OHTTP_RELAY_PORT} — local only, the relay is not independent`);

  return {
    ohttpKeysHex,
    close: () => {
      gateway.close();
      relay.close();
    },
  };
}

const listenOn = (server: http.Server, port: number) =>
  new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

/// What the federation side needs from whichever Zcash chain it runs on.
interface ZcashSide {
  wallet: ZcashWallet;
  federationAccount: string;
  federationAddress: string;
  /// The playground's own user wallet: regtest only.
  userAccount: string | null;
  userAddress: string | null;
  /// MIN_CONFIRMATIONS: counted in 75 s blocks.
  minConfirmations: number;
  nu7ActivationHeight: number | null;
  fundedAtConfirmations: number;
  height(): Promise<number>;
}

function noZcash(userAddress: string | null = null): ZcashSide {
  log(
    ZCASH_NETWORK === "testnet"
      ? "Zcash: the federation's bridge is off; deposits come in through the 1Click stand-in, on testnet"
      : "Zcash: off — the federation runs without its bridge; deposits come in through the fake 1Click"
  );
  return {
    wallet: withoutZcash(),
    federationAccount: "",
    federationAddress: "",
    userAccount: null,
    userAddress,
    minConfirmations: 0,
    nu7ActivationHeight: null,
    fundedAtConfirmations: 0,
    height: async () => 0,
  };
}

async function regtestZcash(): Promise<ZcashSide> {
  log("Zcash (regtest): a new federation account with its stock, and ZEC in the user's wallet");
  const zcash = new RegtestZcash();
  const federationAccount = await zcash.account(zcash.federationWallet, `playground-federation-${Date.now()}`);
  const federationAddress = await zcash.newAddress(zcash.federationWallet, federationAccount);
  const userAccount = await zcash.account(zcash.userWallet, "user");
  const userAddress = await zcash.newAddress(zcash.userWallet, userAccount);
  const userNeedsZec = (await zcash.spendableZat(zcash.userWallet, userAccount)) < USER_MIN_ZAT;
  await zcash.fundFromCoinbase([
    { address: federationAddress, minZat: STOCK_NOTE_ZAT, memoText: STOCK_TOPUP_MEMO },
    { address: federationAddress, minZat: STOCK_NOTE_ZAT, memoText: STOCK_TOPUP_MEMO },
    ...(userNeedsZec ? [{ address: userAddress, minZat: 2n * USER_MIN_ZAT }] : []),
  ]);
  await zcash.mine(MIN_CONFIRMATIONS);
  return {
    wallet: zcash.federationWallet,
    federationAccount,
    federationAddress,
    userAccount,
    userAddress,
    minConfirmations: MIN_CONFIRMATIONS,
    nu7ActivationHeight: null,
    fundedAtConfirmations: MIN_CONFIRMATIONS,
    height: () => zcash.height(),
  };
}

async function testnetWalletCaughtUp(wallet: ZalletClient): Promise<{ tip: number; height: () => Promise<number> }> {
  const status = () =>
    wallet.call<{ fully_synced_height?: number; wallet_tip?: { height?: number }; node_tip?: { height?: number } }>(
      "getwalletstatus",
      []
    );

  const scannedHeight = (current: Awaited<ReturnType<typeof status>>) =>
    current.fully_synced_height ?? current.wallet_tip?.height ?? -1;

  let reportedAt = 0;
  let tip = -1;
  for (;;) {
    const current = await status();
    const scanned = scannedHeight(current);
    tip = current.node_tip?.height ?? -1;
    if (tip > 0 && scanned >= tip) break;
    if (Date.now() - reportedAt > 60_000) {
      log(`Zcash (testnet): the wallet has scanned to ${scanned} of ${tip}; waiting for it to catch up`);
      reportedAt = Date.now();
    }
    await sleep(5_000);
  }
  return { tip, height: async () => (await status()).node_tip?.height ?? -1 };
}

async function testnetZcash(): Promise<ZcashSide> {
  const wallet = new ZalletClient(TESTNET_ZALLET.url, { user: TESTNET_ZALLET.user, password: TESTNET_ZALLET.password });
  const { tip, height } = await testnetWalletCaughtUp(wallet);

  const accounts = await wallet.call<{ name?: string; account_uuid: string }[]>("z_listaccounts", []);
  const existing = accounts.find((account) => account.name === TESTNET_FEDERATION_ACCOUNT)?.account_uuid;
  const federationAccount =
    existing ??
    (await wallet.call<{ account_uuid: string }>("z_getnewaccount", [TESTNET_FEDERATION_ACCOUNT]).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("backed up")) throw err;
      throw new Error(
        "this testnet wallet has no accounts and Zallet won't create one until its recovery phrase is confirmed — run " +
          "`./scripts/zcash_testnet.sh show-phrase`, write the words down, then `./scripts/zcash_testnet.sh confirm-backup`"
      );
    })).account_uuid;
  const { address: federationAddress } = await wallet.call<{ address: string }>("z_getaddressforaccount", [
    federationAccount,
    ["orchard"],
    1,
  ]);
  log(`Zcash (testnet): the federation's deposit address is ${federationAddress}`);
  log(
    `Zcash (testnet): exits are paid from its Zcash stock, which deposits add to. For more, pay that address from ` +
      `your own wallet with the memo "${STOCK_TOPUP_MEMO}" — a faucet sends no memo, so have it pay your wallet first`
  );
  return {
    wallet,
    federationAccount,
    federationAddress,
    userAccount: null,
    userAddress: null,
    minConfirmations: TESTNET_MIN_CONFIRMATIONS,
    nu7ActivationHeight: TESTNET_NU7_ACTIVATION_HEIGHT,
    fundedAtConfirmations: confirmationRule(TESTNET_MIN_CONFIRMATIONS, tip, { nu7ActivationHeight: TESTNET_NU7_ACTIVATION_HEIGHT })
      .confirmations,
    height,
  };
}

async function standInZcash(): Promise<StandInZcash> {
  const auth = { user: TESTNET_ZALLET.user, password: TESTNET_ZALLET.password };
  const wallet = new ZalletClient(TESTNET_ZALLET.url, auth);
  await testnetWalletCaughtUp(wallet);
  type Account = { name?: string; account_uuid: string; addresses?: { diversifier_index: number; ua: string }[] };
  const named = async (client: ZalletClient, name: string) =>
    (await client.call<Account[]>("z_listaccounts", [])).find((account) => account.name === name);
  if (!(await named(wallet, TESTNET_ONE_CLICK_ACCOUNT))) await wallet.call("z_getnewaccount", [TESTNET_ONE_CLICK_ACCOUNT]);
  const account = (await named(wallet, TESTNET_ONE_CLICK_ACCOUNT))!;
  const first = [...(account.addresses ?? [])].sort((a, b) => a.diversifier_index - b.diversifier_index)[0];
  const floatAddress = first?.ua ?? (await wallet.call<{ address: string }>("z_getaddressforaccount", [account.account_uuid])).address;
  const balance = await wallet.getBalanceForAccount(account.account_uuid, 1);
  log(`1Click (stand-in): float ${floatAddress}`);
  log(`1Click (stand-in): float holds ${JSON.stringify(balance?.pools ?? {})} — exits are paid from it; top it up from a testnet faucet`);

  let payer: StandInZcash["payer"];
  try {
    const user = new ZalletClient(TESTNET_USER_ZALLET.url, auth);
    const userAccount = await named(user, TESTNET_USER_ZALLET.account);
    const fromAddress = userAccount?.addresses?.[0]?.ua;
    if (fromAddress) payer = { wallet: user, fromAddress, accountUuid: userAccount!.account_uuid };
    log(`1Click (stand-in): "Send it (playground)" ${fromAddress ? `pays from the user Zallet's ${fromAddress}` : "is off: the user Zallet has no account"}`);
  } catch (err) {
    log(`1Click (stand-in): no user Zallet (${err instanceof Error ? err.message : String(err)}); testers pay from their own wallets`);
  }
  return { wallet, accountUuid: account.account_uuid, floatAddress, minConfirmations: STAND_IN_CONFIRMATIONS, payer };
}

main().catch((err) => {
  log(`setup failed: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
