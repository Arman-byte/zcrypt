import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { FeeLevel, FeeLevelRecord } from "./fees";

// swapping / paying / trading: started but not confirmed.
export type SwapStatus = "swapping" | "swapped" | "needs_review";
export type PayoutStatus = "paying" | "paid" | "done" | "needs_review";
export type BufferTradeStatus = "trading" | "done" | "needs_review";
// settling: the settle_join_split_batch transaction was sent but not confirmed.
export type SettlementStatus = "settling" | "done";
// unrefundable: no usable refund address, or too small to send; a person has to deal with it.
export type RefundStatus = "sending" | "sent" | "needs_review" | "unrefundable";

export interface DepositRef {
  txid: string;
  outputIndex: number;
}

export const depositKey = (ref: DepositRef) => `${ref.txid}:${ref.outputIndex}`;

export interface ReleasedDepositRecord extends DepositRef {
  valueZat: string;
  reason: string;
  releasedAtMs: number;
}

/// A shielded deposit the federation has seen but not yet funded or refunded.
export interface ObservedDeposit extends DepositRef {
  valueZat: string;
  firstSeenMs: number;
  /// The shielded pool the note is in, so its memo can be looked up by txid.
  pool?: string;
  /// Zallet couldn't show the memo when the deposit was first seen.
  memoUnread?: boolean;
}

export interface RefundRecord {
  status: RefundStatus;
  /// What was sent back (the deposit less the network fee), once a send starts.
  amountZat?: string;
  zcashTxid?: string;
  note?: string;
}

/// The refund address is deliberately not stored: this file shouldn't collect users' addresses.
export interface RejectedDepositRecord extends DepositRef {
  reason: string;
  /// What the deposit sent. It is owed to its sender until the refund is sent.
  valueZat: string;
  refund: RefundRecord;
}

export interface AssetDepositRecord extends DepositRef {
  id: string;
  assetId: number;
  notePubkey: string;
  viewPubkey: string;
  /// What the note is worth: what arrived, less the entry fee.
  amountZat: string;
  receivedZat: string;
  feeBps: number;
  insertAfterMs: number;
  /// The token the note is in.
  asset?: "ZEC" | "SOL" | "USDC";
  assetAmount?: string;
  maxZatIn?: string;
  /// scheduled → (SOL, USDC: buying → bought) → sending → done.
  status: "scheduled" | "buying" | "bought" | "sending" | "done" | "needs_review";
  buySignature?: string;
  spentZat?: string;
  signature?: string;
}

export interface ExitSwapRecord {
  id: string;
  asset: "SOL" | "USDC";
  exits: { id: string; amount: string }[];
  status: SwapStatus;
  solanaSignature?: string;
  receivedZat?: string;
  /// Each exit's share of `receivedZat`, once swapped.
  values?: { id: string; zecValueZat: string }[];
  note?: string;
}

export interface ExitPayoutRecord {
  id: string;
  payouts: { id: string; payoutZat: string; feeBps: number }[];
  belowAnonymityFloor: boolean;
  status: PayoutStatus;
  zcashTxids?: string[];
  fulfilledExits: string[];
  note?: string;
}

/// One settlement of shielded operations: the vault paying what a group of join-split operations owes.
export interface SettlementRecord {
  id: string;
  assetId: number;
  /// The operations this batch closes, by op record address.
  opIds: string[];
  payouts: { id: string; recipient: string; amountZat: string }[];
  /// What the batch pays users: the payouts' total.
  totalZat: string;
  operatorZat: string;
  status: SettlementStatus;
  solanaSignature?: string;
  /// What the asset holds.
  asset?: "ZEC" | "SOL" | "USDC";
  proceedsSwap?: {
    status: "due" | SwapStatus;
    solanaSignature?: string;
    receivedZat?: string;
    note?: string;
  };
  /// The relayer's covers' share of `operatorZat`, owed back to its float (cover_return.ts).
  coverValue?: string;
  withdrawFeeValue?: string;
}

export interface CoverReturnRecord {
  id: string;
  assetId: number;
  asset: "ZEC" | "SOL" | "USDC";
  amount: string;
  startedAtMs: number;
  /// sending: sent but not confirmed; a restart sends it to needs_review.
  status: "sending" | "done" | "needs_review";
  solanaSignature?: string;
  /// The Zolana ZEC the return cost: the buy for SOL or USDC, the unit itself for ZEC.
  spentZat?: string;
  note?: string;
}

export interface ExitRefundRecord {
  id: string;
  /// The exit's op record.
  opId: string;
  assetId: number;
  asset: "ZEC" | "SOL" | "USDC";
  /// The exit's `owed` less the relayer's fee, in the asset's base units.
  amount: string;
  notePubkey: string;
  viewPubkey: string;
  reason: string;
  insertAfterMs: number;
  /// scheduled → (SOL, USDC: buying → bought) → sending → done.
  status: "scheduled" | "buying" | "bought" | "sending" | "done" | "needs_review";
  /// The Zolana ZEC a SOL or USDC refund cost to buy.
  spentZat?: string;
  buySignature?: string;
  signature?: string;
  note?: string;
}

/// A USDC buffer buy of Zolana ZEC (buffer.ts).
export interface BufferTradeRecord {
  id: string;
  zat: string;
  maxUsdcIn: string;
  startedAtMs: number;
  status: BufferTradeStatus;
  solanaSignature?: string;
  receivedZat?: string;
  spentUsdc?: string;
  note?: string;
}

export interface VaultNetRecord {
  vaultId: number;
  window: number;
  netValue: string;
  netShares: string;
  allocations: number;
  redemptions: number;
}

interface StateFile {
  observedDeposits: ObservedDeposit[];
  handledDeposits: string[];
  rejectedDeposits: RejectedDepositRecord[];
  /// How many refund sends Zallet has refused per deposit — see `forgetRejected`.
  refundAttempts: Record<string, number>;
  assetDeposits: AssetDepositRecord[];
  exitSwaps: ExitSwapRecord[];
  exitPayouts: ExitPayoutRecord[];
  settlements: SettlementRecord[];
  bufferTrades: BufferTradeRecord[];
  feeLevels: FeeLevelRecord[];
  /// The federation's own Zcash sends not yet seen mined, by txid.
  unminedSends: string[];
  releasedDeposits: ReleasedDepositRecord[];
  vaultNets: VaultNetRecord[];
  coverReturns: CoverReturnRecord[];
  exitRefunds: ExitRefundRecord[];
  /// Asset id → when its next cover-return slot opens (ms).
  coverReturnSlots: Record<string, number>;
}

const emptyState = (): StateFile => ({
  observedDeposits: [],
  handledDeposits: [],
  rejectedDeposits: [],
  refundAttempts: {},
  assetDeposits: [],
  exitSwaps: [],
  exitPayouts: [],
  settlements: [],
  bufferTrades: [],
  feeLevels: [],
  unminedSends: [],
  releasedDeposits: [],
  vaultNets: [],
  coverReturns: [],
  exitRefunds: [],
  coverReturnSlots: {},
});

export class FederationState {
  private data: StateFile = emptyState();

  constructor(private readonly path?: string) {
    if (path && existsSync(path)) this.data = FederationState.load(JSON.parse(readFileSync(path, "utf8")), path);
  }

  /// A state file as this version reads it.
  private static load(saved: any, path: string): StateFile {
    const openBatches = (saved.entryBatches ?? []).filter((batch: any) => batch.status !== "done");
    if (openBatches.length > 0) {
      throw new Error(
        `${path} holds ${openBatches.length} tier entry batch(es) not yet inserted, which this version can't finish. ` +
          "Finish them with the federation from before 2026-10-08, or resolve them by hand, before starting this one."
      );
    }
    const { entryBatches: _entryBatches, ...rest } = saved;
    const data: StateFile = { ...emptyState(), ...rest };
    data.settlements = data.settlements.map((settlement: any) => {
      if (settlement.assetId !== undefined) return settlement;
      const { tierId, retainedZat: _retained, ...fields } = settlement;
      return { ...fields, assetId: tierId };
    });
    return data;
  }

  private save(): void {
    if (!this.path) return;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }

  private static find<T extends { id: string }>(records: T[], id: string): T {
    const record = records.find((r) => r.id === id);
    if (!record) throw new Error(`no record ${id}`);
    return record;
  }

  // Deposits

  isDepositHandled(ref: DepositRef): boolean {
    return this.data.handledDeposits.includes(depositKey(ref));
  }

  /// Remembers a deposit the first time it's seen.
  observeDeposit(deposit: ObservedDeposit): void {
    if (this.isDepositHandled(deposit)) return;
    const key = depositKey(deposit);
    const index = this.data.observedDeposits.findIndex((d) => depositKey(d) === key);
    if (index === -1) {
      this.data.observedDeposits.push(deposit);
    } else {
      const existing = this.data.observedDeposits[index];
      if (!existing.memoUnread || deposit.memoUnread) return;
      const filled: ObservedDeposit = { ...existing };
      delete filled.memoUnread;
      this.data.observedDeposits[index] = filled;
    }
    this.save();
  }

  /// Seen deposits not yet funded or refunded, in the order first seen.
  observedDeposits(): ObservedDeposit[] {
    const handled = new Set(this.data.handledDeposits);
    return this.data.observedDeposits.filter((d) => !handled.has(depositKey(d)));
  }

  private dropObservations(refs: DepositRef[]): void {
    const keys = new Set(refs.map(depositKey));
    this.data.observedDeposits = this.data.observedDeposits.filter((d) => !keys.has(depositKey(d)));
  }

  /// Stops owing a deposit whose transaction left the chain for good.
  releaseDeposit(record: ReleasedDepositRecord): void {
    this.data.releasedDeposits.push(record);
    this.data.handledDeposits.push(depositKey(record));
    this.dropObservations([record]);
    this.save();
  }

  releasedDeposits(): ReleasedDepositRecord[] {
    return this.data.releasedDeposits;
  }

  /// A deposit marked as the federation's own capital: it joins the Zcash stock and is owed to no one.
  recordStockTopUp(ref: DepositRef): void {
    this.data.handledDeposits.push(depositKey(ref));
    this.save();
  }

  recordRejected(rejected: DepositRef & { reason: string; valueZat: bigint }, refund: RefundRecord): void {
    this.data.rejectedDeposits.push({
      txid: rejected.txid,
      outputIndex: rejected.outputIndex,
      reason: rejected.reason,
      valueZat: rejected.valueZat.toString(),
      refund,
    });
    this.data.handledDeposits.push(depositKey(rejected));
    // A send in progress may still be forgotten and retried; anything else is final.
    if (refund.status !== "sending") this.dropObservations([rejected]);
    this.save();
  }

  updateRefund(ref: DepositRef, patch: Partial<RefundRecord>): void {
    const record = this.data.rejectedDeposits.find((r) => depositKey(r) === depositKey(ref));
    if (!record) throw new Error(`no refund recorded for deposit ${depositKey(ref)}`);
    Object.assign(record.refund, patch);
    if (record.refund.status !== "sending") this.dropObservations([ref]);
    this.save();
  }

  forgetRejected(ref: DepositRef): void {
    const key = depositKey(ref);
    this.data.rejectedDeposits = this.data.rejectedDeposits.filter((r) => depositKey(r) !== key);
    this.data.handledDeposits = this.data.handledDeposits.filter((handled) => handled !== key);
    this.data.refundAttempts = { ...this.data.refundAttempts, [key]: this.refundAttempts(ref) + 1 };
    this.save();
  }

  refundAttempts(ref: DepositRef): number {
    return this.data.refundAttempts[depositKey(ref)] ?? 0;
  }

  rejectedDeposits(): RejectedDepositRecord[] {
    return this.data.rejectedDeposits;
  }

  /// Refunds whose send started but was never confirmed.
  interruptedRefunds(): RejectedDepositRecord[] {
    return this.data.rejectedDeposits.filter((r) => r.refund.status === "sending");
  }

  // Asset deposits

  /// Records a pool-asset deposit as handled: from here it is owed as a note, not as a deposit.
  startAssetDeposit(fields: Omit<AssetDepositRecord, "id" | "status">): AssetDepositRecord {
    const record: AssetDepositRecord = {
      ...fields,
      id: `asset-${Date.now()}-${this.data.assetDeposits.length}`,
      status: "scheduled",
    };
    this.data.assetDeposits.push(record);
    this.data.handledDeposits.push(depositKey(fields));
    this.save();
    return record;
  }

  updateAssetDeposit(id: string, patch: Partial<AssetDepositRecord>): AssetDepositRecord {
    const record = FederationState.find(this.data.assetDeposits, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  /// Not yet paid: scheduled, mid-send or waiting for a person.
  openAssetDeposits(): AssetDepositRecord[] {
    return this.data.assetDeposits.filter((d) => d.status !== "done");
  }

  // Exits

  exitSwaps(): ExitSwapRecord[] {
    return this.data.exitSwaps;
  }

  startExitSwap(fields: Pick<ExitSwapRecord, "asset" | "exits">): ExitSwapRecord {
    const record: ExitSwapRecord = { ...fields, id: `swap-${Date.now()}-${this.data.exitSwaps.length}`, status: "swapping" };
    this.data.exitSwaps.push(record);
    this.save();
    return record;
  }

  updateExitSwap(id: string, patch: Partial<ExitSwapRecord>): ExitSwapRecord {
    const record = FederationState.find(this.data.exitSwaps, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  /// Removes a swap that certainly sent nothing, so its exits swap again.
  dropExitSwap(id: string): void {
    this.data.exitSwaps = this.data.exitSwaps.filter((s) => s.id !== id);
    this.save();
  }

  swapFor(exitId: string): ExitSwapRecord | undefined {
    return this.data.exitSwaps.find((s) => s.exits.some((e) => e.id === exitId));
  }

  exitPayouts(): ExitPayoutRecord[] {
    return this.data.exitPayouts;
  }

  startExitPayout(fields: Pick<ExitPayoutRecord, "payouts" | "belowAnonymityFloor">): ExitPayoutRecord {
    const record: ExitPayoutRecord = {
      ...fields,
      id: `payout-${Date.now()}-${this.data.exitPayouts.length}`,
      status: "paying",
      fulfilledExits: [],
    };
    this.data.exitPayouts.push(record);
    this.save();
    return record;
  }

  updateExitPayout(id: string, patch: Partial<ExitPayoutRecord>): ExitPayoutRecord {
    const record = FederationState.find(this.data.exitPayouts, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  /// Removes a payout Zallet refused (nothing was sent), so its exits re-plan.
  dropExitPayout(id: string): void {
    this.data.exitPayouts = this.data.exitPayouts.filter((p) => p.id !== id);
    this.save();
  }

  /// True if an exit already belongs to a payout, so it is never paid twice.
  isExitPaid(exitId: string): boolean {
    return this.data.exitPayouts.some((p) => p.payouts.some((payout) => payout.id === exitId));
  }

  /// The status of the payout carrying an exit, or null if none does.
  exitPayoutStatus(exitId: string): PayoutStatus | null {
    return this.data.exitPayouts.find((p) => p.payouts.some((payout) => payout.id === exitId))?.status ?? null;
  }

  // Shielded-operation settlement

  settlements(): SettlementRecord[] {
    return this.data.settlements;
  }

  startSettlement(
    fields: Pick<SettlementRecord, "assetId" | "opIds" | "payouts" | "totalZat" | "operatorZat" | "asset">
  ): SettlementRecord {
    const record: SettlementRecord = {
      ...fields,
      id: `settle-${Date.now()}-${this.data.settlements.length}`,
      status: "settling",
    };
    this.data.settlements.push(record);
    this.save();
    return record;
  }

  updateSettlement(id: string, patch: Partial<SettlementRecord>): SettlementRecord {
    const record = FederationState.find(this.data.settlements, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  /// Removes a batch the cluster rejected outright, so its operations settle again next run.
  dropSettlement(id: string): void {
    this.data.settlements = this.data.settlements.filter((s) => s.id !== id);
    this.save();
  }

  isOpSettled(opId: string): boolean {
    return this.data.settlements.some((s) => s.opIds.includes(opId));
  }

  // USDC buffer

  bufferTrades(): BufferTradeRecord[] {
    return this.data.bufferTrades;
  }

  startBufferTrade(fields: Pick<BufferTradeRecord, "zat" | "maxUsdcIn" | "startedAtMs">): BufferTradeRecord {
    const record: BufferTradeRecord = { ...fields, id: `buffer-${fields.startedAtMs}-${this.data.bufferTrades.length}`, status: "trading" };
    this.data.bufferTrades.push(record);
    this.save();
    return record;
  }

  updateBufferTrade(id: string, patch: Partial<BufferTradeRecord>): BufferTradeRecord {
    const record = FederationState.find(this.data.bufferTrades, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  /// Removes a buy that certainly sent nothing, so it doesn't count toward the spacing.
  dropBufferTrade(id: string): void {
    this.data.bufferTrades = this.data.bufferTrades.filter((t) => t.id !== id);
    this.save();
  }

  // Fees

  feeLevels(): FeeLevelRecord[] {
    return this.data.feeLevels;
  }

  recordFeeLevel(level: FeeLevel, nowMs: number, retentionMs: number): boolean {
    const current = this.data.feeLevels[this.data.feeLevels.length - 1];
    if (current && current.entryBps === level.entryBps && current.exitBps === level.exitBps) return false;
    const levels = [...this.data.feeLevels, { fromMs: nowMs, entryBps: level.entryBps, exitBps: level.exitBps }];
    const cutoff = nowMs - retentionMs;
    this.data.feeLevels = levels.filter((_, i) => i === levels.length - 1 || levels[i + 1].fromMs > cutoff);
    this.save();
    return true;
  }

  // Unmined sends

  unminedSends(): string[] {
    return this.data.unminedSends;
  }

  recordUnminedSends(txids: string[]): void {
    this.data.unminedSends = [...new Set([...this.data.unminedSends, ...txids])];
    this.save();
  }

  forgetUnminedSend(txid: string): void {
    this.data.unminedSends = this.data.unminedSends.filter((known) => known !== txid);
    this.save();
  }

  // Liquidity vault windows

  vaultNet(vaultId: number, window: number): VaultNetRecord | undefined {
    return this.data.vaultNets.find((n) => n.vaultId === vaultId && n.window === window);
  }

  recordVaultNet(net: VaultNetRecord): void {
    this.data.vaultNets = [
      ...this.data.vaultNets.filter((n) => !(n.vaultId === net.vaultId && n.window === net.window)),
      net,
    ];
    this.save();
  }

  dropVaultNetsBefore(vaultId: number, window: number): void {
    const kept = this.data.vaultNets.filter((n) => n.vaultId !== vaultId || n.window >= window);
    if (kept.length === this.data.vaultNets.length) return;
    this.data.vaultNets = kept;
    this.save();
  }

  // Exit refunds

  exitRefunds(): ExitRefundRecord[] {
    return this.data.exitRefunds;
  }

  exitRefund(opId: string): ExitRefundRecord | undefined {
    return this.data.exitRefunds.find((r) => r.opId === opId);
  }

  startExitRefund(fields: Omit<ExitRefundRecord, "id" | "status">): ExitRefundRecord {
    if (this.exitRefund(fields.opId)) throw new Error(`exit ${fields.opId} already has a refund`);
    const record: ExitRefundRecord = { ...fields, id: `exit-refund-${this.data.exitRefunds.length}-${fields.opId}`, status: "scheduled" };
    this.data.exitRefunds.push(record);
    this.save();
    return record;
  }

  updateExitRefund(id: string, patch: Partial<ExitRefundRecord>): ExitRefundRecord {
    const record = FederationState.find(this.data.exitRefunds, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  // Cover returns

  coverReturns(): CoverReturnRecord[] {
    return this.data.coverReturns;
  }

  startCoverReturn(fields: Pick<CoverReturnRecord, "assetId" | "asset" | "amount" | "startedAtMs">): CoverReturnRecord {
    const record: CoverReturnRecord = {
      ...fields,
      id: `cover-return-${fields.startedAtMs}-${this.data.coverReturns.length}`,
      status: "sending",
    };
    this.data.coverReturns.push(record);
    this.save();
    return record;
  }

  updateCoverReturn(id: string, patch: Partial<CoverReturnRecord>): CoverReturnRecord {
    const record = FederationState.find(this.data.coverReturns, id);
    Object.assign(record, patch);
    this.save();
    return record;
  }

  /// Removes a return that certainly sent nothing, so its value is owed again.
  dropCoverReturn(id: string): void {
    this.data.coverReturns = this.data.coverReturns.filter((r) => r.id !== id);
    this.save();
  }

  coverReturnSlot(assetId: number): number | undefined {
    return this.data.coverReturnSlots[String(assetId)];
  }

  setCoverReturnSlot(assetId: number, atMs: number): void {
    this.data.coverReturnSlots[String(assetId)] = atMs;
    this.save();
  }
}
