// Runs the federation loop against real services until Ctrl+C.

import { readFileSync } from "fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { BufferPolicy, validateBufferPolicy } from "./buffer";
import { FeePolicy, validateFeePolicy } from "./fees";
import { PythPushPriceFeed } from "./prices";
import { writePublicStatus } from "./public_status";
import { ZalletClient } from "./zallet";
import { FederationState } from "./state";
import { cachedMarketSnapshots } from "./markets";
import { FederationDeps, runOnce, withoutZcash } from "./service";
import { AnchorSolanaActions } from "./solana";
import { relayerProgram } from "./asset_decoys";
import { describeNetSteps, resolveNetSteps } from "./net_steps";
import { CoverReturnPolicy, DEFAULT_COVER_RETURN_SLOT_SECONDS, parseCoverReturnUnits } from "./cover_return";
import { poolAssetIds } from "../scripts/sol_pool";

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`missing environment variable ${name}`);
  return value;
}

/// Unset means "use the default".
function optionalNumber(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got "${value}"`);
  return parsed;
}

/// The NU7 height, which must be stated: a number, or "none" for a network that hasn't scheduled it.
function nu7Height(zcashBridge: boolean): number | undefined {
  const value = process.env.ZCASH_NU7_ACTIVATION_HEIGHT;
  if (value === "none" || (!zcashBridge && (value === undefined || value === ""))) return undefined;
  if (value === undefined || value === "") {
    throw new Error('ZCASH_NU7_ACTIVATION_HEIGHT is required with the Zcash bridge on: the activation height, or "none" before it is announced');
  }
  return optionalNumber("ZCASH_NU7_ACTIVATION_HEIGHT");
}

function optionalZat(name: string): bigint | undefined {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number of base units, got "${value}"`);
  return BigInt(value);
}

function requiredZat(name: string): bigint {
  const value = optionalZat(name);
  if (value === undefined) throw new Error(`missing environment variable ${name}`);
  return value;
}

const DEFAULT_ZCASH_TX_FEE_ZAT = 20_000;

async function main(): Promise<void> {
  const wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env("FEDERATION_KEYPAIR"), "utf8"))));
  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  const connection = new Connection(env("SOLANA_RPC_URL"), "confirmed");

  const swapSlippageBps = optionalNumber("SWAP_SLIPPAGE_BPS") ?? 50;
  const maxPriceDeviationBps = optionalNumber("MAX_PRICE_DEVIATION_BPS") ?? 300;
  if (!(swapSlippageBps > 0 && swapSlippageBps < maxPriceDeviationBps && maxPriceDeviationBps < 10_000)) {
    throw new Error("need 0 < SWAP_SLIPPAGE_BPS < MAX_PRICE_DEVIATION_BPS < 10000");
  }

  const solana = AnchorSolanaActions.create({
    connection,
    wallet,
    complianceKeyRaw: Buffer.from(env("FEDERATION_COMPLIANCE_PRIVATE_KEY_HEX"), "hex"),
    zecMint: new PublicKey(env("ZEC_MINT", "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS")),
    usdcMint: new PublicKey(env("USDC_MINT", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")),
    swapSlippageBps,
  });
  await solana.requireOperatorKey();

  // Starting values, not tuned: production fees come from testnet flow data.
  const fees: FeePolicy = {
    baseFeeBps: optionalNumber("FEE_BASE_BPS") ?? 50,
    maxAdjustBps: optionalNumber("FEE_MAX_ADJUST_BPS") ?? 75,
    stepBps: optionalNumber("FEE_STEP_BPS") ?? 25,
    minFeeBps: optionalNumber("FEE_MIN_BPS") ?? -25,
    targetSolanaShare: optionalNumber("FEE_TARGET_SOLANA_SHARE") ?? 0.5,
    graceMs: (optionalNumber("FEE_GRACE_SECONDS") ?? 600) * 1000,
  };
  validateFeePolicy(fees);

  let buffer: BufferPolicy | undefined;
  if (optionalZat("BUFFER_SOLANA_LOW_ZAT") !== undefined) {
    buffer = {
      solanaLowZat: requiredZat("BUFFER_SOLANA_LOW_ZAT"),
      solanaTargetZat: requiredZat("BUFFER_SOLANA_TARGET_ZAT"),
      maxTradeZat: requiredZat("BUFFER_MAX_TRADE_ZAT"),
      minTradeZat: optionalZat("BUFFER_MIN_TRADE_ZAT") ?? 1_000_000n,
      minSecondsBetweenTrades: optionalNumber("BUFFER_MIN_SECONDS_BETWEEN_TRADES") ?? 600,
    };
    validateBufferPolicy(buffer);
  }

  // Vault windows, and which of them the relayer rounds and so seals.
  const vaultWindowMs = optionalNumber("VAULT_WINDOW_MS") ?? 60_000;
  let netSteps = new Map<number, bigint>();
  if (vaultWindowMs > 0) {
    const program = relayerProgram(connection, wallet);
    netSteps = await resolveNetSteps(program, await poolAssetIds(connection, program.programId), process.env.VAULT_NET_STEP);
    log(`vault windows every ${vaultWindowMs}ms; rounded nets (sealed by the relayer): ${describeNetSteps(netSteps)}`);
  } else {
    log("vault windows off (VAULT_WINDOW_MS=0) — no vault is marked, netted or moved");
  }

  // Cover value back to the relayer's float.
  let coverReturn: CoverReturnPolicy | undefined;
  const returnTo = process.env.COVER_RETURN_TO;
  if (returnTo) {
    const relayer = new PublicKey(returnTo).toBase58();
    if (relayer === wallet.publicKey.toBase58()) throw new Error("COVER_RETURN_TO is the federation's own key, not the relayer's");
    const units = parseCoverReturnUnits("COVER_RETURN_UNITS", process.env.COVER_RETURN_UNITS);
    if (units.size === 0) throw new Error("COVER_RETURN_TO is set but COVER_RETURN_UNITS names no asset");
    const slotSeconds = optionalNumber("COVER_RETURN_SLOT_SECONDS") ?? DEFAULT_COVER_RETURN_SLOT_SECONDS;
    if (!(slotSeconds > 0)) throw new Error("COVER_RETURN_SLOT_SECONDS must be positive");
    coverReturn = { relayer, units, slotSeconds };
    log(
      `cover returns to ${relayer}: ${[...units].map(([id, unit]) => `asset ${id} in units of ${unit}`).join(", ")}, ` +
        `one per slot of ${slotSeconds}–${slotSeconds * 2}s`
    );
  } else {
    log("cover returns off (COVER_RETURN_TO unset): the relayer's cover value stays in this account; its float needs topping up by hand");
  }

  const zcashBridge = (process.env.ZCASH_BRIDGE ?? "on").toLowerCase() !== "off";
  if (!zcashBridge) log("Zcash bridge off (ZCASH_BRIDGE=off): no deposits from or payouts to Zcash; exits to Zcash are refunded as pool notes");

  const statusFile = env("FEDERATION_STATUS_FILE", "federation-status.json");
  const deps: FederationDeps = {
    zcash: zcashBridge
      ? new ZalletClient(env("ZALLET_RPC_URL"), { user: env("ZALLET_RPC_USER"), password: env("ZALLET_RPC_PASSWORD") })
      : withoutZcash(),
    solana,
    // Pyth's sponsored push feeds heartbeat about once a minute.
    prices: new PythPushPriceFeed(connection, {
      maxAgeSeconds: optionalNumber("PRICE_MAX_AGE_SECONDS") ?? 120,
      maxConfidenceBps: optionalNumber("PRICE_MAX_CONFIDENCE_BPS") ?? 100,
    }),
    state: new FederationState(env("FEDERATION_STATE_FILE", "federation-state.json")),
    config: {
      zcashBridge,
      zcashAccountUuid: zcashBridge ? env("ZCASH_ACCOUNT_UUID") : "",
      zcashShieldedAddress: zcashBridge ? env("ZCASH_SHIELDED_ADDRESS") : "",
      fees,
      zcashTxFeeZat: optionalNumber("ZCASH_TX_FEE_ZAT") ?? DEFAULT_ZCASH_TX_FEE_ZAT,
      minConfirmations: Number(env("MIN_CONFIRMATIONS", "10")),
      nu7ActivationHeight: nu7Height(zcashBridge),
      maxPriceDeviationBps,
      maxInsertDelaySeconds: optionalNumber("MAX_INSERT_DELAY_SECONDS"),
      minExitBatchSize: optionalNumber("MIN_EXIT_BATCH_SIZE"),
      maxExitHoldSeconds: optionalNumber("MAX_EXIT_HOLD_SECONDS"),
      exitSettleDelaySeconds: optionalNumber("EXIT_SETTLE_DELAY_SECONDS"),
      solanaStockLowZat: optionalZat("SOLANA_STOCK_LOW_ZAT"),
      zcashStockLowZat: optionalZat("ZCASH_STOCK_LOW_ZAT"),
      zcashStockBucketZat: optionalZat("ZCASH_STOCK_BUCKET_ZAT"),
      zcashStockCeilingZat: optionalZat("ZCASH_STOCK_CEILING_ZAT"),
      buffer,
      coverReturn,
      ...(vaultWindowMs > 0 ? { vaultWindowMs, vaultSealedByRelayer: (vault) => netSteps.has(vault.assetId) } : {}),
    },
    log,
    publishStatus: (status) => writePublicStatus(statusFile, status),
    // The pools an exit's SOL or USDC is swapped through, published for the app.
    ...(process.env.PUBLISH_MARKETS === "0" ? {} : { markets: cachedMarketSnapshots(connection, { log }) }),
  };

  const { minExitBatchSize = 1, maxExitHoldSeconds, maxInsertDelaySeconds = 0 } = deps.config;
  if (zcashBridge && (minExitBatchSize <= 1 || maxInsertDelaySeconds <= 0)) {
    log(
      `WARNING: timing protection off (MIN_EXIT_BATCH_SIZE=${minExitBatchSize}, ` +
        `MAX_INSERT_DELAY_SECONDS=${maxInsertDelaySeconds}) — a lone deposit or exit can be matched to its ` +
        `note or payout by timing; set both for real users`
    );
  }
  if (minExitBatchSize > 1 && maxExitHoldSeconds === undefined) {
    log("WARNING: an exit floor is set without its hold timeout — held exits can wait indefinitely");
  }
  if (zcashBridge && !buffer) log("USDC buffer off (BUFFER_SOLANA_LOW_ZAT unset): only fees rebalance the stocks");
  if (!zcashBridge) {
    const seen = deps.state.observedDeposits().length;
    const interrupted = deps.state.interruptedRefunds().length;
    const unmined = deps.state.unminedSends().length;
    log(
      "WARNING: ZEC sent to the federation's Zcash address while the bridge is off is neither funded nor refunded " +
        "until it is back on — take the address down wherever it is published"
    );
    if (seen + interrupted + unmined > 0) {
      log(
        `WARNING: the bridge went off with Zcash work open: ${seen} deposit(s) seen but not yet funded or refunded, ` +
          `${interrupted} refund(s) mid-send, ${unmined} send(s) not yet mined — turn the bridge back on to finish them, or settle them by hand`
      );
    }
  }

  const intervalMs = Number(env("POLL_INTERVAL_MS", "60000"));
  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
    log("stopping after the current run");
  });

  while (!stopping) {
    try {
      await runOnce(deps);
    } catch (err) {
      log(`run failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
