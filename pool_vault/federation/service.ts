// The federation's reserve loop.

import { VaultActions, VaultView, runVaultWindows } from "./vault_windows";
import { randomInt } from "crypto";
import { BufferPolicy, planBufferBuy } from "./buffer";
import { CoverReturnPolicy, coverOwed, coverReturnStep, nextCoverReturnSlot } from "./cover_return";
import { exitRefundAmount, exitRefundReason, exitRefundReasonWithoutZcash } from "./exit_refunds";
import { FeeLevel, FeePolicy, entryFeesFor, exitFeeFor, feeLevel, noteAfterEntryFee } from "./fees";
import { AssetDepositMemo, STOCK_TOPUP_MEMO, memoRefundAddress, parseAssetDepositMemo } from "./memo";
import {
  ASSETS,
  Asset,
  ExitBatch,
  PendingExit,
  PricedExit,
  RejectedDeposit,
  JoinSplitSettlementBatch,
  UnsettledJoinSplitOp,
  planExitPayouts,
  planJoinSplitSettlement,
} from "./planner";
import { PriceFeed, PriceUnavailableError, UsdPrice, maxZecIn, minZecOut, oracleAssetValue, oracleZecValue } from "./prices";
import { FederationPublicStatus, MarketSnapshot, buildPublicStatus, buildPublicStatusWithoutZcash } from "./public_status";
import { FreeStock, freeStock, zcashBalance } from "./stock";
import { ConfirmationRule, confirmationRule } from "./confirmations";
import { DepositRef, FederationState, depositKey } from "./state";
import { decodeTextMemo, Payment, readableMemoHex, UnspentOutput, ZalletOperationFailedError, ZalletRpcError } from "./zallet";

export type PrivacyPolicy = "FullPrivacy" | "AllowRevealedRecipients" | "AllowRevealedSenders";

export interface ZcashWallet {
  listUnspent(minconf?: number): Promise<UnspentOutput[]>;
  sendMany(fromAddress: string, payments: Payment[], privacyPolicy?: PrivacyPolicy): Promise<string>;
  waitForOperation(operationId: string): Promise<string[]>;
  /// Why a payout or refund can't be sent to `address`, or null if it can.
  payoutAddressProblem(address: string): Promise<string | null>;
  /// Confirmations of a transaction; 0 if it's unmined, dropped or unknown.
  transactionConfirmations(txid: string): Promise<number>;
  outputMemo(txid: string, pool: string, outputIndex: number, accountUuid: string): Promise<string | null>;
  pendingChangeZat(txid: string, accountUuid: string): Promise<bigint | null>;
  transactionExpiry?(txid: string): Promise<{ status: string; expiryHeight: number; chainHeight: number } | null>;
  /// The chain tip's height.
  chainHeight?(): Promise<number>;
}

export function withoutZcash(): ZcashWallet {
  const off = async (): Promise<never> => {
    throw new Error("the Zcash bridge is off");
  };
  return {
    listUnspent: off,
    sendMany: off,
    waitForOperation: off,
    payoutAddressProblem: off,
    transactionConfirmations: off,
    outputMemo: off,
    pendingChangeZat: off,
  };
}

export const REORG_LIMIT_BLOCKS = 100;

export type { PendingExit };

export type SwapAsset = "SOL" | "USDC";

export class NotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotSentError";
  }
}

export class SwapNotSentError extends NotSentError {
  constructor(message: string) {
    super(message);
    this.name = "SwapNotSentError";
  }
}

export interface SolanaActions {
  depositAssetNote(assetId: number, address: { notePubkey: Buffer; viewPubkey: Buffer }, amount: bigint, source: string): Promise<string>;
  poolAssetKind(assetId: number): Promise<Asset | null>;
  unsettledJoinSplitOps(): Promise<UnsettledJoinSplitOp[]>;
  /// Pays a planned join-split batch.
  settleJoinSplitBatch(batch: JoinSplitSettlementBatch): Promise<string>;
  /// Zolana ZEC in the operator's wallet: the Solana stock, before what's owed.
  zecBalance(): Promise<bigint>;
  /// USDC (base units) in the operator's wallet: the buffer, plus settled exits' USDC not yet swapped.
  usdcBalance(): Promise<bigint>;
  swapToZec(asset: SwapAsset, amount: bigint, minZatOut: bigint): Promise<{ signature: string; receivedZat: bigint }>;
  /// Buys exactly `zat` of Zolana ZEC with USDC.
  buyZecWithUsdc(zat: bigint, maxUsdcIn: bigint): Promise<{ signature: string; receivedZat: bigint; spentUsdc: bigint }>;
  returnCover?(
    asset: Asset,
    amount: bigint,
    relayer: string,
    maxZatIn: bigint
  ): Promise<{ signature: string; spentZat: bigint }>;
  buyAssetWithZec?(asset: SwapAsset, amount: bigint, maxZatIn: bigint): Promise<{ signature: string; spentZat: bigint }>;
  depositBoughtNote?(assetId: number, address: { notePubkey: Buffer; viewPubkey: Buffer }, amount: bigint): Promise<string>;
  /// Liquidity vaults' window boundaries (vault_windows.ts).
  vaults?: VaultActions;
}

export interface FederationConfig {
  zcashBridge?: boolean;
  zcashAccountUuid: string;
  zcashShieldedAddress: string;
  fees: FeePolicy;
  /// Budget for one federation Zcash transaction's ZIP-317 fee, in zatoshis.
  zcashTxFeeZat: number;
  minConfirmations: number;
  /// The height NU7 activates at on this network.
  nu7ActivationHeight?: number;
  /// How far, in basis points, a DEX trade's worst-case fill may be from the oracle price (prices.ts).
  maxPriceDeviationBps: number;
  /// Upper bound, in seconds, on the random wait between scheduling a deposit's note and creating it.
  maxInsertDelaySeconds?: number;
  /// Exit-side floor (see `planExitPayouts`). Defaults to 1 (no floor).
  minExitBatchSize?: number;
  /// Pay an undersized exit group once its oldest request has waited this many seconds.
  maxExitHoldSeconds?: number;
  /// Log a stock alert when a side's free stock falls below this.
  solanaStockLowZat?: bigint;
  zcashStockLowZat?: bigint;
  zcashStockBucketZat?: bigint;
  zcashStockCeilingZat?: bigint;
  /// The USDC buffer (buffer.ts). Omit to never buy.
  buffer?: BufferPolicy;
  /// How often each liquidity vault's window closes (vault_windows.ts).
  vaultWindowMs?: number;
  /// The relayer seals vault windows, to round their nets first (vault_boundary.ts).
  vaultSealedByRelayer?: boolean | ((vault: VaultView) => boolean);
  exitSettleDelaySeconds?: number;
  /// Moving the relayer's cover value back to its token accounts (cover_return.ts).
  coverReturn?: CoverReturnPolicy;
}

export const DEFAULT_EXIT_SETTLE_DELAY_SECONDS = 600;

export interface FederationDeps {
  zcash: ZcashWallet;
  solana: SolanaActions;
  prices: PriceFeed;
  state: FederationState;
  config: FederationConfig;
  log?: (message: string) => void;
  /// Wall clock in milliseconds. Defaults to Date.now.
  now?: () => number;
  randomInt?: (maxExclusive: number) => number;
  /// Receives the status the app reads (fees, deposit amounts, coarse stock) once per run.
  publishStatus?: (status: FederationPublicStatus) => void;
  markets?: () => Promise<MarketSnapshot[]>;
}

/// How many times a refund Zallet refuses is retried, one attempt per run, before it's set aside.
export const MAX_REFUND_ATTEMPTS = 20;

export const FEE_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const DEFAULT_ZCASH_STOCK_BUCKET_ZAT = 1_000_000_000n;
export const DEFAULT_ZCASH_STOCK_CEILING_ZAT = 10_000_000_000n;

const now = (deps: FederationDeps) => (deps.now ?? Date.now)();
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function runOnce(deps: FederationDeps): Promise<void> {
  resumeInterrupted(deps);
  if (deps.config.zcashBridge === false) return runOnceWithoutZcash(deps);
  const wallet = await readWallet(deps);
  const stock = await readStock(deps, wallet);
  const level = updateFeeLevel(deps, stock);
  const confirmations = await depositConfirmations(deps);
  await publishStatus(deps, stock, level, confirmations);
  await runEntry(deps, wallet, stock.free.solanaZat, confirmations.confirmations);
  await insertDueAssetNotes(deps);
  await runExitRefunds(deps);
  await runExit(deps);
  await runJoinSplitSettlement(deps);
  await runVaults(deps);
  // After settlement: that is when a SOL or USDC exit's asset arrives.
  await runProceedsSwaps(deps);
  await runCoverReturns(deps);
  await runBuffer(deps);
}

/// `runOnce` with the Zcash bridge off: the Solana side's jobs, in the same order.
async function runOnceWithoutZcash(deps: FederationDeps): Promise<void> {
  await publishStatusWithoutZcash(deps);
  await insertDueAssetNotes(deps);
  await runExitRefunds(deps);
  await runJoinSplitSettlement(deps);
  await runVaults(deps);
  await runProceedsSwaps(deps);
  await runCoverReturns(deps);
}

async function runVaults(deps: FederationDeps): Promise<void> {
  const { solana, config } = deps;
  if (!solana.vaults || !config.vaultWindowMs) return;
  await runVaultWindows({
    vaults: solana.vaults,
    state: deps.state,
    windowMs: config.vaultWindowMs,
    now: () => now(deps),
    log: deps.log,
    relayerSeals: config.vaultSealedByRelayer,
  });
}

function resumeInterrupted({ state, log }: FederationDeps): void {
  for (const rejected of state.interruptedRefunds()) {
    state.updateRefund(rejected, { status: "needs_review", note: "interrupted while sending; outcome unknown" });
    log?.(`refund for deposit ${depositKey(rejected)} needs review: interrupted while sending`);
  }
  for (const swap of state.exitSwaps().filter((s) => s.status === "swapping")) {
    state.updateExitSwap(swap.id, { status: "needs_review", note: "interrupted while swapping; outcome unknown" });
    log?.(`exit swap ${swap.id} needs review: interrupted while swapping`);
  }
  for (const deposit of state.openAssetDeposits().filter((d) => d.status === "sending" || d.status === "buying")) {
    state.updateAssetDeposit(deposit.id, { status: "needs_review" });
    log?.(
      deposit.status === "buying"
        ? `${deposit.id} needs review: interrupted while buying its ${deposit.asset} — check the chain before buying again`
        : `${deposit.id} needs review: interrupted while creating its note — check the chain before sending again`
    );
  }
  for (const payout of state.exitPayouts().filter((p) => p.status === "paying")) {
    state.updateExitPayout(payout.id, { status: "needs_review", note: "interrupted while paying; outcome unknown" });
    log?.(`exit payout ${payout.id} needs review: interrupted while paying`);
  }
  // Safe to redo, unlike the three above: see `SettlementStatus`.
  for (const settlement of state.settlements().filter((s) => s.status === "settling")) {
    state.dropSettlement(settlement.id);
    log?.(`settlement ${settlement.id} was interrupted; re-planning it from the chain`);
  }
  for (const settlement of state.settlements().filter((s) => s.proceedsSwap?.status === "swapping")) {
    state.updateSettlement(settlement.id, {
      proceedsSwap: { status: "needs_review", note: "interrupted while swapping; outcome unknown" },
    });
    log?.(`settlement ${settlement.id}'s proceeds swap needs review: interrupted while swapping`);
  }
  for (const trade of state.bufferTrades().filter((t) => t.status === "trading")) {
    state.updateBufferTrade(trade.id, { status: "needs_review", note: "interrupted while trading; outcome unknown" });
    log?.(`buffer buy ${trade.id} needs review: interrupted while trading`);
  }
  for (const record of state.exitRefunds().filter((r) => r.status === "buying" || r.status === "sending")) {
    state.updateExitRefund(record.id, { status: "needs_review", note: `interrupted while ${record.status}; outcome unknown` });
    log?.(`exit refund ${record.id} needs review: interrupted while ${record.status}`);
  }
  for (const record of state.coverReturns().filter((r) => r.status === "sending")) {
    state.updateCoverReturn(record.id, { status: "needs_review", note: "interrupted while sending; outcome unknown" });
    log?.(`cover return ${record.id} needs review: interrupted while sending`);
  }
}

interface WalletView {
  /// The account's unspent shielded notes: deposits and change alike.
  notes: UnspentOutput[];
  /// Unspent deposits, by `txid:outindex`.
  deposits: Map<string, UnspentOutput>;
  /// The memos (hex) of undecided unspent deposits, by `txid:outindex`.
  memos: Map<string, string>;
}

async function readWallet(deps: FederationDeps): Promise<WalletView> {
  const { zcash, state, config } = deps;
  const notes = (await zcash.listUnspent(0)).filter(
    (o) => o.pool !== "transparent" && o.account_uuid === config.zcashAccountUuid
  );
  const deposits = new Map<string, UnspentOutput>();
  const memos = new Map<string, string>();
  for (const output of notes) {
    if (output.walletInternal) continue;
    const ref = { txid: output.txid, outputIndex: output.outindex ?? 0 };
    const key = depositKey(ref);
    deposits.set(key, output);
    if (state.isDepositHandled(ref)) continue;
    const seen = { ...ref, pool: output.pool, valueZat: String(output.valueZat), firstSeenMs: now(deps) };
    // Zallet lists a note before it has stored the note's memo, showing a placeholder instead.
    const memoHex =
      readableMemoHex(output.memo) ?? (await zcash.outputMemo(output.txid, output.pool, ref.outputIndex, config.zcashAccountUuid));
    if (memoHex === null) {
      state.observeDeposit({ ...seen, memoUnread: true });
      continue;
    }
    memos.set(key, memoHex);
    if (recordIfStockTopUp(deps, ref, output.valueZat, memoHex)) continue;
    state.observeDeposit(seen);
  }
  return { notes, deposits, memos };
}

/// Marks a deposit whose memo is `zpool1:stock` as the federation's own capital.
function recordIfStockTopUp(deps: FederationDeps, ref: DepositRef, valueZat: number | string, memoHex: string): boolean {
  if (decodeTextMemo(memoHex)?.trim() !== STOCK_TOPUP_MEMO) return false;
  deps.state.recordStockTopUp(ref);
  deps.log?.(`stock top-up of ${valueZat} zat received (${depositKey(ref)})`);
  return true;
}

/// What each side owes before its balance is free to commit (see stock.ts).
function owedZat(state: FederationState): { onSolana: bigint; onZcash: bigint } {
  let onSolana = 0n;
  let onZcash = 0n;
  for (const deposit of state.openAssetDeposits()) {
    if (deposit.asset === ASSETS.SOL || deposit.asset === ASSETS.USDC) {
      if (deposit.status !== "bought" && deposit.status !== "sending") onSolana += BigInt(deposit.maxZatIn ?? "0");
    } else {
      onSolana += BigInt(deposit.amountZat);
    }
    onZcash += BigInt(deposit.receivedZat);
  }
  for (const deposit of state.observedDeposits()) onZcash += BigInt(deposit.valueZat);
  for (const rejected of state.rejectedDeposits()) {
    if (rejected.refund.status !== "sent") onZcash += BigInt(rejected.valueZat);
  }
  for (const payout of state.exitPayouts()) {
    if (payout.status === "paying" || payout.status === "needs_review") {
      for (const { payoutZat } of payout.payouts) onZcash += BigInt(payoutZat);
    }
  }
  return { onSolana, onZcash };
}

interface StockReading {
  free: FreeStock;
  /// The operator wallet's Zolana ZEC, before anything owed is taken out.
  solanaBalanceZat: bigint;
}

async function readStock(deps: FederationDeps, wallet: WalletView): Promise<StockReading> {
  const owed = owedZat(deps.state);
  const solanaBalanceZat = await deps.solana.zecBalance();
  const free = freeStock({
    solanaZecZat: solanaBalanceZat,
    zcash: zcashBalance(
      wallet.notes.map((note) => ({
        valueZat: BigInt(note.valueZat),
        confirmations: note.confirmations,
        walletInternal: note.walletInternal,
      }))
    ),
    owedOnSolanaZat: owed.onSolana,
    owedOnZcashZat: owed.onZcash,
    zcashUnminedChangeZat: await unminedChangeZat(deps),
  });
  return { free, solanaBalanceZat };
}

async function unminedChangeZat(deps: FederationDeps): Promise<bigint> {
  let total = 0n;
  for (const txid of [...deps.state.unminedSends()]) {
    const change = await deps.zcash.pendingChangeZat(txid, deps.config.zcashAccountUuid);
    if (change === null) deps.state.forgetUnminedSend(txid);
    else total += change;
  }
  return total;
}

async function droppedForGood(deps: FederationDeps, ref: DepositRef): Promise<string | null> {
  if (!deps.zcash.transactionExpiry) return null;
  const tx = await deps.zcash.transactionExpiry(ref.txid);
  const key = depositKey(ref);
  if (!tx) {
    deps.log?.(`deposit ${key} waits: its note is gone and Zallet no longer knows its transaction — needs manual review`);
    return null;
  }
  if (tx.status !== "expired") return null;
  if (tx.expiryHeight === 0) {
    deps.log?.(`deposit ${key} waits: its transaction is unmined and never expires — needs manual review`);
    return null;
  }
  const finalAt = tx.expiryHeight + REORG_LIMIT_BLOCKS;
  if (tx.chainHeight < finalAt) {
    deps.log?.(`deposit ${key} waits: its transaction expired unmined at ${tx.expiryHeight}; released at height ${finalAt}`);
    return null;
  }
  return `its transaction expired unmined at height ${tx.expiryHeight}, and the chain is now at ${tx.chainHeight}`;
}

/// Sets this run's fee level.
function updateFeeLevel(deps: FederationDeps, stock: StockReading): FeeLevel {
  const { config, state, log } = deps;
  const level = feeLevel(stock.solanaBalanceZat, stock.free.zcashUnownedZat, config.fees);
  if (state.recordFeeLevel(level, now(deps), FEE_HISTORY_RETENTION_MS)) {
    log?.(
      `fees now entry ${level.entryBps} bps, exit ${level.exitBps} bps ` +
        `(stock: ${stock.solanaBalanceZat} zat on Solana, ${stock.free.zcashUnownedZat} zat on Zcash)`
    );
  }
  if (config.solanaStockLowZat !== undefined && stock.free.solanaZat < config.solanaStockLowZat) {
    log?.(`STOCK LOW: ${stock.free.solanaZat} zat free on Solana (alert below ${config.solanaStockLowZat})`);
  }
  if (config.zcashStockLowZat !== undefined && stock.free.zcashZat < config.zcashStockLowZat) {
    log?.(`STOCK LOW: ${stock.free.zcashZat} zat free on Zcash (alert below ${config.zcashStockLowZat})`);
  }
  return level;
}

/// This run's confirmation rule.
async function depositConfirmations(deps: FederationDeps): Promise<ConfirmationRule> {
  const { config } = deps;
  const schedule = { nu7ActivationHeight: config.nu7ActivationHeight ?? null };
  let tip: number | null = null;
  if (schedule.nu7ActivationHeight !== null && deps.zcash.chainHeight) {
    try {
      tip = await deps.zcash.chainHeight();
    } catch (err) {
      deps.log?.(`reading the Zcash chain tip failed, so deposits are held to NU7's block count: ${message(err)}`);
    }
  }
  return confirmationRule(config.minConfirmations, tip, schedule);
}

async function publishStatus(deps: FederationDeps, stock: StockReading, level: FeeLevel, confirmations: ConfirmationRule): Promise<void> {
  if (!deps.publishStatus) return;
  const { config } = deps;
  try {
    const markets = deps.markets
      ? await deps.markets().catch((err) => {
          deps.log?.(`reading the markets failed: ${message(err)}`);
          return [] as MarketSnapshot[];
        })
      : undefined;
    deps.publishStatus(
      buildPublicStatus({
        nowSeconds: Math.floor(now(deps) / 1000),
        zcashDepositAddress: config.zcashShieldedAddress,
        minConfirmations: confirmations.confirmations,
        blockSeconds: confirmations.blockSeconds,
        feeGraceMs: config.fees.graceMs,
        level,
        solanaBalanceZat: stock.solanaBalanceZat,
        zcashStockZat: stock.free.zcashUnownedZat,
        zcashBucketZat: config.zcashStockBucketZat ?? DEFAULT_ZCASH_STOCK_BUCKET_ZAT,
        zcashCeilingZat: config.zcashStockCeilingZat ?? DEFAULT_ZCASH_STOCK_CEILING_ZAT,
        markets,
      })
    );
  } catch (err) {
    deps.log?.(`publishing the federation status failed: ${message(err)}`);
  }
}

async function publishStatusWithoutZcash(deps: FederationDeps): Promise<void> {
  if (!deps.publishStatus) return;
  try {
    const markets = deps.markets
      ? await deps.markets().catch((err) => {
          deps.log?.(`reading the markets failed: ${message(err)}`);
          return [] as MarketSnapshot[];
        })
      : undefined;
    deps.publishStatus(buildPublicStatusWithoutZcash({ nowSeconds: Math.floor(now(deps) / 1000), markets }));
  } catch (err) {
    deps.log?.(`publishing the federation status failed: ${message(err)}`);
  }
}

async function runEntry(deps: FederationDeps, wallet: WalletView, solanaStockZat: bigint, minConfirmations: number): Promise<void> {
  const { zcash, state, config } = deps;
  /// Deposits into a pool asset (`zpool2`): a note of what arrived.
  const assetDeposits: { ref: DepositRef; valueZat: bigint; firstSeenMs: number; confirmations: number; memo: AssetDepositMemo }[] = [];
  /// Everything else: refunded once confirmed (`refuseDeposit`).
  const refused: { ref: DepositRef; valueZat: bigint; confirmations: number; memoText: string | null }[] = [];
  for (const observed of state.observedDeposits()) {
    const ref = { txid: observed.txid, outputIndex: observed.outputIndex };
    const key = depositKey(ref);
    const valueZat = BigInt(observed.valueZat);
    const output = wallet.deposits.get(key);
    if (output) {
      const memoHex = wallet.memos.get(key);
      if (memoHex === undefined) {
        deps.log?.(`deposit ${key} waits: Zallet can't show its memo yet`);
        continue;
      }
      const memoText = decodeTextMemo(memoHex);
      const assetMemo = parseAssetDepositMemo(memoText ?? "");
      if (assetMemo) {
        assetDeposits.push({ ref, valueZat, firstSeenMs: observed.firstSeenMs, confirmations: output.confirmations, memo: assetMemo });
      } else {
        refused.push({ ref, valueZat, confirmations: output.confirmations, memoText });
      }
      continue;
    }
    const dropped = await droppedForGood(deps, ref);
    if (dropped) {
      state.releaseDeposit({ ...ref, valueZat: observed.valueZat, reason: dropped, releasedAtMs: now(deps) });
      deps.log?.(`deposit ${key} released: ${dropped} — nothing arrived, so nothing is owed`);
      continue;
    }
    // Its memo is read from the transaction while Zallet still shows it.
    const memoHex =
      observed.pool === undefined ? null : await zcash.outputMemo(ref.txid, observed.pool, ref.outputIndex, config.zcashAccountUuid);
    if (memoHex === null && observed.memoUnread) {
      deps.log?.(`deposit ${key} waits: its note left the unspent set before its memo could be read`);
      continue;
    }
    if (memoHex !== null && recordIfStockTopUp(deps, ref, observed.valueZat, memoHex)) continue;
    const memoText = memoHex === null ? null : decodeTextMemo(memoHex);
    const assetMemo = memoText === null ? null : parseAssetDepositMemo(memoText);
    const confirmations = await zcash.transactionConfirmations(ref.txid);
    if (assetMemo) {
      assetDeposits.push({ ref, valueZat, firstSeenMs: observed.firstSeenMs, confirmations, memo: assetMemo });
    } else {
      refused.push({ ref, valueZat, confirmations, memoText });
    }
  }
  await scheduleAssetDeposits(deps, assetDeposits, solanaStockZat, minConfirmations);
  for (const deposit of refused) {
    if (deposit.confirmations < minConfirmations) continue;
    await refundRejectedDeposit(
      deps,
      {
        ...deposit.ref,
        valueZat: deposit.valueZat,
        reason: refusalReason(deposit.memoText),
        refundAddress: memoRefundAddress(deposit.memoText),
      },
      deposit.memoText !== null
    );
  }
}

/// A deposit returned because what it sent buys nothing in the pool it names.
function tooSmall(
  deposit: { ref: DepositRef; valueZat: bigint; memo: AssetDepositMemo },
  what: string
): RejectedDeposit {
  return {
    ...deposit.ref,
    valueZat: deposit.valueZat,
    reason: `it is too small to fund ${what}`,
    refundAddress: deposit.memo.refundAddress ?? null,
  };
}

/// Why a deposit that isn't a `zpool2` deposit is being returned.
function refusalReason(memoText: string | null): string {
  if (memoText === null) return "its memo can't be read";
  if (memoText.trim().startsWith("zpool1:")) return "it is a tier deposit (zpool1), and tiers no longer exist";
  if (memoText.trim().startsWith("zpool2:")) return "its memo is not a valid pool deposit memo";
  return "its memo names no pool deposit";
}

async function scheduleAssetDeposits(
  deps: FederationDeps,
  incoming: { ref: DepositRef; valueZat: bigint; firstSeenMs: number; confirmations: number; memo: AssetDepositMemo }[],
  solanaStockZat: bigint,
  minConfirmations: number
): Promise<bigint> {
  const { state, config } = deps;
  let stock = solanaStockZat;
  for (const deposit of incoming) {
    const key = depositKey(deposit.ref);
    if (deposit.confirmations < minConfirmations) continue;
    const kind = await deps.solana.poolAssetKind(deposit.memo.assetId);
    const buysAsset = kind === ASSETS.SOL || kind === ASSETS.USDC;
    if (kind === null || (buysAsset && !deps.solana.buyAssetWithZec)) {
      await refundRejectedDeposit(
        deps,
        {
          ...deposit.ref,
          valueZat: deposit.valueZat,
          reason:
            kind === null
              ? `memo names pool asset ${deposit.memo.assetId}, which doesn't exist`
              : `memo names pool asset ${deposit.memo.assetId}, which holds ${kind} — this federation can't buy it`,
          refundAddress: deposit.memo.refundAddress ?? null,
        },
        true
      );
      continue;
    }
    const feeBps = Math.min(...entryFeesFor(state.feeLevels(), deposit.firstSeenMs, config.fees.graceMs));
    const amount = noteAfterEntryFee(deposit.valueZat, feeBps);
    if (amount <= 0n) {
      await refundRejectedDeposit(deps, tooSmall(deposit, "a note after the entry fee"), true);
      continue;
    }
    // What the note is, in its own token, and the ZEC it can take to buy.
    let conversion: { asset: Asset; assetAmount: bigint; maxZatIn: bigint } | null = null;
    if (buysAsset) {
      try {
        const [assetPrice, zecPrice] = await Promise.all([deps.prices.usdPrice(kind), deps.prices.usdPrice(ASSETS.ZEC)]);
        const prices = { asset: assetPrice, zec: zecPrice };
        const assetAmount = oracleAssetValue(kind, amount, prices);
        conversion = { asset: kind, assetAmount, maxZatIn: maxZecIn(kind, assetAmount, prices, config.maxPriceDeviationBps) };
      } catch (err) {
        if (!(err instanceof PriceUnavailableError)) throw err;
        deps.log?.(`deposit ${key} into pool asset ${deposit.memo.assetId} waits for a ${kind} price: ${err.message}`);
        continue;
      }
      if (conversion.assetAmount <= 0n) {
        await refundRejectedDeposit(deps, tooSmall(deposit, `a ${kind} note`), true);
        continue;
      }
    }
    const reserved = conversion ? conversion.maxZatIn : amount;
    if (reserved > stock) {
      deps.log?.(`STOCK LOW: pool asset ${deposit.memo.assetId}: deposit ${key} waits for Solana stock`);
      continue;
    }
    stock -= reserved;
    const maxDelaySeconds = config.maxInsertDelaySeconds ?? 0;
    const delaySeconds = maxDelaySeconds > 0 ? (deps.randomInt ?? randomInt)(maxDelaySeconds + 1) : 0;
    const record = state.startAssetDeposit({
      ...deposit.ref,
      assetId: deposit.memo.assetId,
      notePubkey: deposit.memo.notePubkey.toString("hex"),
      viewPubkey: deposit.memo.viewPubkey.toString("hex"),
      amountZat: amount.toString(),
      receivedZat: deposit.valueZat.toString(),
      feeBps,
      insertAfterMs: now(deps) + delaySeconds * 1000,
      ...(conversion
        ? { asset: conversion.asset, assetAmount: conversion.assetAmount.toString(), maxZatIn: conversion.maxZatIn.toString() }
        : {}),
    });
    deps.log?.(
      conversion
        ? `${record.id}: a note of ${conversion.assetAmount} ${conversion.asset} base units (${amount} zat at the oracle) in pool asset ${record.assetId} scheduled in ${delaySeconds}s`
        : `${record.id}: a note of ${amount} zat in pool asset ${record.assetId} scheduled in ${delaySeconds}s`
    );
  }
  return stock;
}

/// Creates the scheduled pool-asset notes whose delay has passed.
async function insertDueAssetNotes(deps: FederationDeps): Promise<void> {
  const { solana, state } = deps;
  for (const record of state.openAssetDeposits()) {
    if ((record.status !== "scheduled" && record.status !== "bought") || record.insertAfterMs > now(deps)) continue;
    const bought = record.asset === ASSETS.SOL || record.asset === ASSETS.USDC;
    const address = { notePubkey: Buffer.from(record.notePubkey, "hex"), viewPubkey: Buffer.from(record.viewPubkey, "hex") };

    if (bought && record.status === "scheduled") {
      if (!solana.buyAssetWithZec || !solana.depositBoughtNote) {
        deps.log?.(`${record.id} waits: this federation can't buy ${record.asset}`);
        continue;
      }
      state.updateAssetDeposit(record.id, { status: "buying" });
      try {
        const result = await solana.buyAssetWithZec(record.asset as SwapAsset, BigInt(record.assetAmount!), BigInt(record.maxZatIn!));
        state.updateAssetDeposit(record.id, { status: "bought", buySignature: result.signature, spentZat: result.spentZat.toString() });
      } catch (err) {
        if (err instanceof NotSentError) {
          state.updateAssetDeposit(record.id, { status: "scheduled" });
          deps.log?.(`${record.id}: ${record.asset} not bought yet, retrying next run: ${message(err)}`);
        } else {
          state.updateAssetDeposit(record.id, { status: "needs_review" });
          deps.log?.(`${record.id} needs review: buying its ${record.asset} failed with its outcome unknown (${message(err)})`);
        }
        continue;
      }
    }

    const before = bought ? "bought" : "scheduled";
    state.updateAssetDeposit(record.id, { status: "sending" });
    try {
      const signature = bought
        ? await solana.depositBoughtNote!(record.assetId, address, BigInt(record.assetAmount!))
        : await solana.depositAssetNote(record.assetId, address, BigInt(record.amountZat), depositKey(record));
      state.updateAssetDeposit(record.id, { status: "done", signature });
      deps.log?.(
        bought
          ? `${record.id}: note of ${record.assetAmount} ${record.asset} base units created in pool asset ${record.assetId}`
          : `${record.id}: note of ${record.amountZat} zat created in pool asset ${record.assetId}`
      );
    } catch (err) {
      if (err instanceof NotSentError) {
        state.updateAssetDeposit(record.id, { status: before });
        deps.log?.(`${record.id}: note not created yet, retrying next run: ${message(err)}`);
      } else {
        state.updateAssetDeposit(record.id, { status: "needs_review" });
        deps.log?.(`${record.id} needs review: the note's send failed with its outcome unknown (${message(err)}) — check the chain before sending again`);
      }
    }
  }
}

/// Pays what the join-split operations owe.
async function runJoinSplitSettlement(deps: FederationDeps): Promise<void> {
  const { solana, state } = deps;
  const all = (await solana.unsettledJoinSplitOps()).filter((op) => !state.isOpSettled(op.id));
  const ops = exitShapedReady(all, deps);
  const waiting = all.length - ops.length;
  if (waiting > 0) {
    deps.log?.(`join-split settlement: ${waiting} exit-shaped operation(s) wait before closing`);
  }
  if (ops.length === 0) return;

  const plan = planJoinSplitSettlement(ops);
  for (const { id, problem } of plan.needsReview) {
    deps.log?.(`join-split operation ${id} can't be settled: ${problem} — needs manual review`);
  }

  for (const batch of plan.batches) {
    const record = state.startSettlement({
      assetId: batch.assetId,
      opIds: batch.opIds,
      payouts: batch.payouts.map((payout) => ({
        id: payout.id,
        recipient: payout.recipient,
        amountZat: payout.amountZat.toString(),
      })),
      totalZat: batch.totalZat.toString(),
      operatorZat: batch.operatorZat.toString(),
      asset: ops.find((op) => op.id === batch.opIds[0])?.asset ?? undefined,
    });
    try {
      const signature = await solana.settleJoinSplitBatch(batch);
      const swapDue = record.asset !== undefined && record.asset !== ASSETS.ZEC && batch.operatorZat > 0n;
      state.updateSettlement(record.id, {
        status: "done",
        solanaSignature: signature,
        ...(swapDue ? { proceedsSwap: { status: "due" as const } } : {}),
        // In the same write as `done`: from here the relayer is owed it.
        ...(batch.coverValue > 0n ? { coverValue: batch.coverValue.toString() } : {}),
        ...(batch.withdrawFeeValue > 0n ? { withdrawFeeValue: batch.withdrawFeeValue.toString() } : {}),
      });
      deps.log?.(
        `join-split settlement ${record.id}: closed ${batch.opIds.length} operation(s) on asset ${batch.assetId}, paying ${batch.totalZat} to ${batch.payouts.length} recipient(s) and ${batch.operatorZat} to the federation's own account`
      );
    } catch (err) {
      state.dropSettlement(record.id);
      deps.log?.(`join-split settlement ${record.id} failed, re-planning next run: ${message(err)}`);
    }
  }
}

/// Which join-split operations may close now.
function exitShapedReady(ops: UnsettledJoinSplitOp[], deps: FederationDeps): UnsettledJoinSplitOp[] {
  const exitShaped = (op: UnsettledJoinSplitOp) => op.action === "ExitToZcash" || op.action === "Cover";
  // Paid on Zcash, or given back as a pool note: either way the user has it.
  const paid = (op: UnsettledJoinSplitOp) => {
    const status = deps.state.exitPayoutStatus(op.id);
    return status === "paid" || status === "done" || deps.state.exitRefund(op.id)?.status === "done";
  };
  const delay = deps.config.exitSettleDelaySeconds ?? DEFAULT_EXIT_SETTLE_DELAY_SECONDS;
  const cutoff = Math.floor(now(deps) / 1000) - delay;
  const old = ops.filter((op) => exitShaped(op) && op.createdAt <= cutoff);
  const held = new Set(old.filter((op) => op.action === "ExitToZcash" && !paid(op)).map((op) => op.assetId));
  for (const assetId of held) {
    deps.log?.(`join-split settlement: an exit on asset ${assetId} still waits for its Zcash payout — its exit-shaped operations stay open`);
  }
  return ops.filter((op) => !exitShaped(op) || (op.createdAt <= cutoff && !held.has(op.assetId)));
}

async function refundRejectedDeposit(deps: FederationDeps, rejected: RejectedDeposit, memoReadable: boolean): Promise<void> {
  const { zcash, state, config } = deps;
  const key = depositKey(rejected);
  const setAside = (note: string) => {
    state.recordRejected(rejected, { status: "unrefundable", note });
    deps.log?.(`rejected deposit ${key} (${rejected.reason}) needs a manual refund: ${note}`);
  };

  if (!rejected.refundAddress) {
    return setAside(
      memoReadable ? "its memo has no refund address" : "its note was spent before it was decided; read its memo in Zallet by txid"
    );
  }
  const amountZat = rejected.valueZat - BigInt(config.zcashTxFeeZat);
  if (amountZat <= 0n) return setAside("it doesn't cover the network fee");
  if (state.refundAttempts(rejected) >= MAX_REFUND_ATTEMPTS) {
    return setAside(`Zallet refused the refund ${MAX_REFUND_ATTEMPTS} times`);
  }
  const problem = await zcash.payoutAddressProblem(rejected.refundAddress);
  if (problem) return setAside(`refund address rejected: ${problem}`);

  state.recordRejected(rejected, { status: "sending", amountZat: amountZat.toString() });
  let txid: string;
  try {
    const operationId = await zcash.sendMany(
      config.zcashShieldedAddress,
      [{ address: rejected.refundAddress, amountZat }],
      "FullPrivacy"
    );
    [txid] = await zcash.waitForOperation(operationId);
  } catch (err) {
    // Zallet's messages can echo the refund address, so neither is logged.
    if (err instanceof ZalletRpcError || err instanceof ZalletOperationFailedError) {
      state.forgetRejected(rejected);
      deps.log?.(`refund for deposit ${key} refused by Zallet, nothing sent; retrying next run`);
    } else {
      state.updateRefund(rejected, { status: "needs_review", note: "interrupted while sending; outcome unknown" });
      deps.log?.(`refund for deposit ${key} needs review: interrupted while sending`);
    }
    return;
  }
  state.updateRefund(rejected, { status: "sent", zcashTxid: txid });
  state.recordUnminedSends([txid]);
  deps.log?.(`refunded deposit ${key} (${rejected.reason})`);
}

async function runExit(deps: FederationDeps): Promise<void> {
  const { zcash, state, config } = deps;
  const onChain = await pendingExits(deps);
  const pending = new Map(onChain.map((exit) => [exit.id, exit]));
  for (const record of state.exitPayouts().filter((p) => p.status === "paid")) {
    state.updateExitPayout(record.id, { status: "done" });
  }

  const payable: PendingExit[] = [];
  for (const exit of onChain) {
    // A refunded exit is never paid as well (exit_refunds.ts).
    if (state.isExitPaid(exit.id) || state.exitRefund(exit.id)) continue;
    let problem = exit.problem ?? (exit.asset ? null : "unsupported asset");
    if (!problem) {
      const addressProblem = await zcash.payoutAddressProblem(exit.zcashAddress);
      if (addressProblem) problem = `Zcash payout address rejected: ${addressProblem}`;
    }
    if (problem) {
      deps.log?.(`exit ${exit.id} can't be processed: ${problem} — needs manual review`);
      continue;
    }
    payable.push(exit);
  }

  const oracle = await oraclePrices(
    deps,
    payable.filter((exit) => exit.asset !== ASSETS.ZEC)
  );
  const priced: PricedExit[] = [];
  for (const exit of payable) {
    if (exit.asset === ASSETS.ZEC) {
      priced.push({ ...exit, zecValueZat: exit.amount });
      continue;
    }
    const prices = oracle.get(exit.asset!);
    if (prices) priced.push({ ...exit, zecValueZat: oracleZecValue(exit.asset!, exit.amount, prices) });
  }
  if (priced.length === 0) return;

  // Read again: this run's refunds and insertions changed what the account can spend.
  const { free } = await readStock(deps, await readWallet(deps));
  const nowMs = now(deps);
  const stockAfterFee = free.zcashZat - BigInt(config.zcashTxFeeZat);
  const plan = planExitPayouts(priced, {
    nowSeconds: Math.floor(nowMs / 1000),
    exitFeeBps: (exit) => exitFeeFor(state.feeLevels(), exit.requestedAt * 1000, nowMs, config.fees.graceMs),
    minExitBatchSize: config.minExitBatchSize,
    maxExitHoldSeconds: config.maxExitHoldSeconds,
    zcashStockZat: stockAfterFee > 0n ? stockAfterFee : 0n,
  });

  if (plan.held) {
    deps.log?.(
      `holding ${plan.held.exitCount} exit(s): needs ${plan.held.needed} more before paying ` +
        `(oldest waiting ${plan.held.oldestWaitSeconds}s)`
    );
  }
  if (plan.waitingForStock > 0) deps.log?.(`STOCK LOW: ${plan.waitingForStock} exit(s) waiting for Zcash stock`);
  if (plan.batch) await payExits(deps, plan.batch, pending);
}

/// The exits waiting to be paid: join-splits whose decrypted intent is `ExitToZcash`.
async function pendingExits(deps: FederationDeps): Promise<PendingExit[]> {
  const joinSplits = await deps.solana.unsettledJoinSplitOps();
  return joinSplits
    .filter((op) => op.action === "ExitToZcash" && !op.problem && op.zcashAddress && op.owed > op.feeZat)
    .map((op) => ({
      id: op.id,
      asset: op.asset ?? null,
      amount: op.owed - op.feeZat,
      zcashAddress: op.zcashAddress!,
      requestedAt: op.createdAt,
    }));
}

/// The oracle prices for each asset `exits` need, against ZEC.
async function oraclePrices(deps: FederationDeps, exits: PendingExit[]): Promise<Map<Asset, { asset: UsdPrice; zec: UsdPrice }>> {
  const prices = new Map<Asset, { asset: UsdPrice; zec: UsdPrice }>();
  for (const asset of new Set(exits.map((exit) => exit.asset!))) {
    try {
      const [assetPrice, zecPrice] = await Promise.all([deps.prices.usdPrice(asset), deps.prices.usdPrice(ASSETS.ZEC)]);
      prices.set(asset, { asset: assetPrice, zec: zecPrice });
    } catch (err) {
      if (!(err instanceof PriceUnavailableError)) throw err;
      const waiting = exits.filter((exit) => exit.asset === asset).length;
      deps.log?.(`${waiting} ${asset} exit(s) wait for a price: ${err.message}`);
    }
  }
  return prices;
}

async function runProceedsSwaps(deps: FederationDeps): Promise<void> {
  const { state, config } = deps;
  for (const settlement of state.settlements()) {
    if (settlement.proceedsSwap?.status !== "due") continue;
    const asset = settlement.asset as typeof ASSETS.SOL | typeof ASSETS.USDC;
    const amount = BigInt(settlement.operatorZat);
    let minZatOut: bigint;
    try {
      const [assetPrice, zecPrice] = await Promise.all([deps.prices.usdPrice(asset), deps.prices.usdPrice(ASSETS.ZEC)]);
      minZatOut = minZecOut(asset, amount, { asset: assetPrice, zec: zecPrice }, config.maxPriceDeviationBps);
    } catch (err) {
      if (!(err instanceof PriceUnavailableError)) throw err;
      deps.log?.(`settlement ${settlement.id}'s ${asset} swap waits for a price: ${err.message}`);
      continue;
    }

    state.updateSettlement(settlement.id, { proceedsSwap: { status: "swapping" } });
    let result: { signature: string; receivedZat: bigint };
    try {
      result = await deps.solana.swapToZec(asset, amount, minZatOut);
    } catch (err) {
      if (err instanceof SwapNotSentError) {
        state.updateSettlement(settlement.id, { proceedsSwap: { status: "due" } });
        deps.log?.(`settlement ${settlement.id}'s ${asset} swap not sent, retrying next run: ${err.message}`);
      } else {
        state.updateSettlement(settlement.id, {
          proceedsSwap: { status: "needs_review", note: "interrupted while swapping; outcome unknown" },
        });
        deps.log?.(`settlement ${settlement.id}'s proceeds swap needs review: interrupted while swapping`);
      }
      continue;
    }
    if (result.receivedZat <= 0n) {
      state.updateSettlement(settlement.id, {
        proceedsSwap: { status: "needs_review", solanaSignature: result.signature, note: "the swap delivered no Zolana ZEC" },
      });
      deps.log?.(`settlement ${settlement.id}'s proceeds swap needs review: it delivered no Zolana ZEC`);
      continue;
    }
    state.updateSettlement(settlement.id, {
      proceedsSwap: { status: "swapped", solanaSignature: result.signature, receivedZat: result.receivedZat.toString() },
    });
    deps.log?.(`settlement ${settlement.id}: swapped ${amount} ${asset} → ${result.receivedZat} zat`);
  }
}

async function runExitRefunds(deps: FederationDeps): Promise<void> {
  const { solana, state, zcash, config } = deps;
  if (!solana.unsettledJoinSplitOps || !solana.depositBoughtNote) return;

  const exits = (await solana.unsettledJoinSplitOps()).filter(
    (op) => op.action === "ExitToZcash" && !state.isOpSettled(op.id) && !state.isExitPaid(op.id) && !state.exitRefund(op.id)
  );
  const bridgeOn = config.zcashBridge !== false;
  for (const op of exits) {
    const addressProblem = bridgeOn && op.zcashAddress && op.asset ? await zcash.payoutAddressProblem(op.zcashAddress) : null;
    const reason = bridgeOn ? exitRefundReason(op, addressProblem) : exitRefundReasonWithoutZcash(op);
    if (!reason) continue;
    if (!op.refundTo) {
      deps.log?.(`exit ${op.id} can't be paid (${reason}) and names no refund address — needs manual review`);
      continue;
    }
    const amount = exitRefundAmount(op);
    const maxDelaySeconds = config.maxInsertDelaySeconds ?? 0;
    const delaySeconds = maxDelaySeconds > 0 ? (deps.randomInt ?? randomInt)(maxDelaySeconds + 1) : 0;
    const record = state.startExitRefund({
      opId: op.id,
      assetId: op.assetId,
      asset: op.asset!,
      amount: amount.toString(),
      notePubkey: op.refundTo.notePubkey.toString("hex"),
      viewPubkey: op.refundTo.viewPubkey.toString("hex"),
      reason,
      insertAfterMs: now(deps) + delaySeconds * 1000,
    });
    if (amount === 0n) {
      // It took out only the relayer's fee: nothing to give back, and the exit can close.
      state.updateExitRefund(record.id, { status: "done", note: "nothing to refund" });
    }
    deps.log?.(`exit ${op.id} can't be paid (${reason}): refunding ${amount} as a pool note in ${delaySeconds}s (${record.id})`);
  }

  for (const record of state.exitRefunds()) {
    if ((record.status !== "scheduled" && record.status !== "bought") || record.insertAfterMs > now(deps)) continue;
    await sendExitRefund(deps, record.id);
  }
}

/// One refund's next steps: the buy for SOL or USDC, then the note.
async function sendExitRefund(deps: FederationDeps, id: string): Promise<void> {
  const { solana, state, config } = deps;
  let record = state.exitRefunds().find((r) => r.id === id)!;
  const amount = BigInt(record.amount);
  const freeSolanaZat = async () => (await solana.zecBalance()) - owedZat(state).onSolana;

  if (record.status === "scheduled" && record.asset !== ASSETS.ZEC) {
    if (!solana.buyAssetWithZec) {
      deps.log?.(`exit refund ${record.id} waits: this federation can't buy ${record.asset}`);
      return;
    }
    let maxZatIn: bigint;
    try {
      const [assetPrice, zecPrice] = await Promise.all([deps.prices.usdPrice(record.asset), deps.prices.usdPrice(ASSETS.ZEC)]);
      maxZatIn = maxZecIn(record.asset, amount, { asset: assetPrice, zec: zecPrice }, config.maxPriceDeviationBps);
    } catch (err) {
      if (!(err instanceof PriceUnavailableError)) throw err;
      deps.log?.(`exit refund ${record.id} waits for a price: ${err.message}`);
      return;
    }
    if (maxZatIn > (await freeSolanaZat())) {
      deps.log?.(`exit refund ${record.id} waits for free Solana stock (needs up to ${maxZatIn} zat)`);
      return;
    }
    state.updateExitRefund(record.id, { status: "buying" });
    try {
      const bought = await solana.buyAssetWithZec(record.asset, amount, maxZatIn);
      record = state.updateExitRefund(record.id, { status: "bought", buySignature: bought.signature, spentZat: bought.spentZat.toString() });
    } catch (err) {
      if (err instanceof NotSentError) {
        state.updateExitRefund(record.id, { status: "scheduled" });
        deps.log?.(`exit refund ${record.id}: buy not sent, retrying next run: ${err.message}`);
      } else {
        state.updateExitRefund(record.id, { status: "needs_review", note: "interrupted while buying; outcome unknown" });
        deps.log?.(`exit refund ${record.id} needs review: interrupted while buying`);
      }
      return;
    }
  }

  if (record.status === "scheduled" && record.asset === ASSETS.ZEC && amount > (await freeSolanaZat())) {
    deps.log?.(`exit refund ${record.id} waits for free Solana stock (needs ${amount} zat)`);
    return;
  }

  const before = record.status;
  state.updateExitRefund(record.id, { status: "sending" });
  try {
    const signature = await solana.depositBoughtNote!(
      record.assetId,
      { notePubkey: Buffer.from(record.notePubkey, "hex"), viewPubkey: Buffer.from(record.viewPubkey, "hex") },
      amount
    );
    state.updateExitRefund(record.id, { status: "done", signature });
    deps.log?.(`exit refund ${record.id}: ${amount} given back as a pool note in asset ${record.assetId}`);
  } catch (err) {
    if (err instanceof NotSentError) {
      state.updateExitRefund(record.id, { status: before });
      deps.log?.(`exit refund ${record.id}: note not created, retrying next run: ${err.message}`);
    } else {
      state.updateExitRefund(record.id, { status: "needs_review", note: "interrupted while sending; outcome unknown" });
      deps.log?.(`exit refund ${record.id} needs review: interrupted while sending`);
    }
  }
}

async function runCoverReturns(deps: FederationDeps): Promise<void> {
  const { state, config, solana } = deps;
  const policy = config.coverReturn;
  if (!policy || !solana.returnCover) return;
  const nowMs = now(deps);
  const draw = () => nextCoverReturnSlot(nowMs, policy.slotSeconds, deps.randomInt ?? randomInt);

  for (const [assetId, unit] of policy.units) {
    const slotMs = state.coverReturnSlot(assetId);
    if (slotMs === undefined) {
      // The first slot is drawn like every other, not opened at start-up.
      state.setCoverReturnSlot(assetId, draw());
      continue;
    }
    const owed = coverOwed(state, assetId);
    const step = coverReturnStep({ nowMs, slotMs, owed, unit });
    if (step.action === "wait") continue;
    if (step.action === "skip") {
      state.setCoverReturnSlot(assetId, draw());
      continue;
    }

    // The asset as the settlements that owe it recorded it.
    const asset = state
      .settlements()
      .find((s) => s.assetId === assetId && s.coverValue !== undefined && s.asset !== undefined)?.asset;
    if (!asset) {
      deps.log?.(`cover return on asset ${assetId} waits: no settlement says which token it holds`);
      continue;
    }

    let maxZatIn = step.amount;
    if (asset !== ASSETS.ZEC) {
      try {
        const [assetPrice, zecPrice] = await Promise.all([deps.prices.usdPrice(asset), deps.prices.usdPrice(ASSETS.ZEC)]);
        maxZatIn = maxZecIn(asset, step.amount, { asset: assetPrice, zec: zecPrice }, config.maxPriceDeviationBps);
      } catch (err) {
        if (!(err instanceof PriceUnavailableError)) throw err;
        deps.log?.(`cover return on asset ${assetId} waits for a price: ${err.message}`);
        continue;
      }
    }
    // Users first: only stock nobody is owed pays for a return.
    const freeSolanaZat = (await solana.zecBalance()) - owedZat(state).onSolana;
    if (maxZatIn > freeSolanaZat) {
      deps.log?.(`cover return on asset ${assetId} waits for free Solana stock (needs up to ${maxZatIn} zat)`);
      continue;
    }

    const record = state.startCoverReturn({ assetId, asset, amount: step.amount.toString(), startedAtMs: nowMs });
    let result: { signature: string; spentZat: bigint };
    try {
      result = await solana.returnCover(asset, step.amount, policy.relayer, maxZatIn);
    } catch (err) {
      if (err instanceof SwapNotSentError) {
        state.dropCoverReturn(record.id);
        deps.log?.(`cover return on asset ${assetId} not sent, retrying next run: ${err.message}`);
      } else {
        state.updateCoverReturn(record.id, { status: "needs_review", note: "interrupted while sending; outcome unknown" });
        state.setCoverReturnSlot(assetId, draw());
        deps.log?.(`cover return ${record.id} needs review: interrupted while sending`);
      }
      continue;
    }
    state.updateCoverReturn(record.id, {
      status: "done",
      solanaSignature: result.signature,
      spentZat: result.spentZat.toString(),
    });
    state.setCoverReturnSlot(assetId, draw());
    deps.log?.(`cover return ${record.id}: sent ${step.amount} ${asset} to the relayer for ${result.spentZat} zat`);
  }
}

async function payExits(deps: FederationDeps, batch: ExitBatch, pending: Map<string, PendingExit>): Promise<void> {
  const { zcash, state, config } = deps;
  const record = state.startExitPayout({
    payouts: batch.payouts.map((p) => ({ id: p.id, payoutZat: p.payoutZat.toString(), feeBps: p.feeBps })),
    belowAnonymityFloor: batch.belowAnonymityFloor,
  });
  const payments: Payment[] = batch.payouts.map((p) => ({ address: pending.get(p.id)!.zcashAddress, amountZat: p.payoutZat }));
  let txids: string[];
  try {
    const operationId = await zcash.sendMany(config.zcashShieldedAddress, payments, "FullPrivacy");
    txids = await zcash.waitForOperation(operationId);
  } catch (err) {
    // As with refunds, Zallet's messages can echo payout addresses.
    if (err instanceof ZalletRpcError || err instanceof ZalletOperationFailedError) {
      state.dropExitPayout(record.id);
      deps.log?.(`exit payout for ${batch.payouts.length} exit(s) refused by Zallet, nothing sent; retrying next run`);
    } else {
      state.updateExitPayout(record.id, { status: "needs_review", note: "interrupted while paying; outcome unknown" });
      deps.log?.(`exit payout ${record.id} needs review: interrupted while paying`);
    }
    return;
  }
  state.updateExitPayout(record.id, { status: "done", zcashTxids: txids });
  state.recordUnminedSends(txids);
  if (batch.belowAnonymityFloor) {
    deps.log?.(`exit payout ${record.id}: ${batch.payouts.length} exit(s) paid below the anonymity floor after the hold timeout`);
  }
  deps.log?.(`exit payout ${record.id}: paid ${record.payouts.length} Zcash exit(s)`);
}

/// Refills the Solana stock from the USDC buffer when the wallet's Zolana ZEC runs low (buffer.ts).
async function runBuffer(deps: FederationDeps): Promise<void> {
  const { config, state, solana } = deps;
  if (!config.buffer) return;
  const solanaBalanceZat = await solana.zecBalance();
  if (solanaBalanceZat >= config.buffer.solanaLowZat) return;

  const usdcBalance = await solana.usdcBalance();
  const owedUsdc = state
    .settlements()
    .filter((s) => s.asset === ASSETS.USDC && s.proceedsSwap && s.proceedsSwap.status !== "swapped")
    .reduce((sum, s) => sum + BigInt(s.operatorZat), 0n);
  const usdcAvailable = usdcBalance > owedUsdc ? usdcBalance - owedUsdc : 0n;

  let prices: { zec: Awaited<ReturnType<PriceFeed["usdPrice"]>>; usdc: Awaited<ReturnType<PriceFeed["usdPrice"]>> };
  try {
    const [zec, usdc] = await Promise.all([deps.prices.usdPrice(ASSETS.ZEC), deps.prices.usdPrice(ASSETS.USDC)]);
    prices = { zec, usdc };
  } catch (err) {
    if (!(err instanceof PriceUnavailableError)) throw err;
    deps.log?.(`buffer buy waits for a price: ${err.message}`);
    return;
  }

  const nowMs = now(deps);
  const lastStarted = state.bufferTrades().reduce<number | undefined>(
    (latest, trade) => (latest === undefined || trade.startedAtMs > latest ? trade.startedAtMs : latest),
    undefined
  );
  const decision = planBufferBuy({
    solanaBalanceZat,
    usdcAvailable,
    prices,
    maxPriceDeviationBps: config.maxPriceDeviationBps,
    policy: config.buffer,
    nowSeconds: Math.floor(nowMs / 1000),
    lastTradeStartedAtSeconds: lastStarted === undefined ? undefined : Math.floor(lastStarted / 1000),
  });
  if (decision.action === "none") return;
  if (decision.action === "wait") {
    deps.log?.(`buffer buy waits: ${decision.reason}`);
    return;
  }

  const record = state.startBufferTrade({ zat: decision.zat.toString(), maxUsdcIn: decision.maxUsdcIn.toString(), startedAtMs: nowMs });
  let result: { signature: string; receivedZat: bigint; spentUsdc: bigint };
  try {
    result = await solana.buyZecWithUsdc(decision.zat, decision.maxUsdcIn);
  } catch (err) {
    if (err instanceof SwapNotSentError) {
      state.dropBufferTrade(record.id);
      deps.log?.(`buffer buy of ${decision.zat} zat not sent, retrying next run: ${err.message}`);
    } else {
      state.updateBufferTrade(record.id, { status: "needs_review", note: "interrupted while trading; outcome unknown" });
      deps.log?.(`buffer buy ${record.id} needs review: interrupted while trading`);
    }
    return;
  }
  state.updateBufferTrade(record.id, {
    status: "done",
    solanaSignature: result.signature,
    receivedZat: result.receivedZat.toString(),
    spentUsdc: result.spentUsdc.toString(),
  });
  deps.log?.(`buffer buy ${record.id}: ${result.receivedZat} zat for ${result.spentUsdc} USDC base units`);
}

export type { DepositRef };
