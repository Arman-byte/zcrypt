import { randomBytes } from "crypto";
import { PrivacyPolicy, ZcashWallet } from "../federation/service";
import { TRUSTED_CONFIRMATIONS, UNTRUSTED_CONFIRMATIONS } from "../federation/stock";
import { Payment, UnspentOutput, ZalletRpcError } from "../federation/zallet";

interface FakeNote {
  txid: string;
  outindex: number;
  valueZat: bigint;
  memoHex: string;
  walletInternal: boolean;
}

/// A ZIP 302 text memo: UTF-8, zero-padded to 512 bytes.
function textMemoHex(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > 512) throw new Error("memo exceeds 512 bytes");
  return Buffer.concat([bytes, Buffer.alloc(512 - bytes.length)]).toString("hex");
}

/// ZIP 302's "no memo", which Zallet lists for a note sent without one.
const NO_MEMO_HEX = "f6" + "00".repeat(511);

export class FakeZallet implements ZcashWallet {
  private height = 0;
  private notes: FakeNote[] = [];
  private receivedMemos = new Map<string, string>();
  /// Height each transaction was mined at; null while it waits for a block.
  private minedAt = new Map<string, number | null>();
  private operations = new Map<string, string>();
  /// Every send, in order: what the federation paid, to whom, and how.
  readonly sent: { txid: string; payments: Payment[]; privacyPolicy?: PrivacyPolicy }[] = [];

  constructor(readonly options: { accountUuid: string; address: string; txFeeZat: bigint }) {}

  get blockHeight(): number {
    return this.height;
  }

  async chainHeight(): Promise<number> {
    return this.height;
  }

  /// Someone outside the wallet sends it shielded ZEC, optionally with a text memo.
  receive(valueZat: bigint, memoText?: string): string {
    const txid = randomBytes(32).toString("hex");
    this.minedAt.set(txid, null);
    const memoHex = memoText === undefined ? NO_MEMO_HEX : textMemoHex(memoText);
    this.notes.push({ txid, outindex: 0, valueZat, memoHex, walletInternal: false });
    this.receivedMemos.set(`${txid}:0`, memoHex);
    return txid;
  }

  /// Mines `blocks` blocks; waiting transactions land in the first.
  mine(blocks = 1): void {
    for (let i = 0; i < blocks; i++) {
      this.height++;
      for (const [txid, at] of this.minedAt) if (at === null) this.minedAt.set(txid, this.height);
    }
  }

  private confirmationsOf(txid: string): number {
    const at = this.minedAt.get(txid);
    return at === undefined || at === null ? 0 : this.height - at + 1;
  }

  balanceZat(): bigint {
    return this.notes.reduce((sum, note) => sum + note.valueZat, 0n);
  }

  /// Everything this wallet has sent to `address`.
  receivedBy(address: string): bigint {
    return this.sent
      .flatMap((send) => send.payments)
      .filter((payment) => payment.address === address)
      .reduce((sum, payment) => sum + payment.amountZat, 0n);
  }

  /// Like Zallet, lists a note only once its transaction is mined.
  async listUnspent(): Promise<UnspentOutput[]> {
    return this.notes.filter((note) => this.confirmationsOf(note.txid) > 0).map((note) => ({
      txid: note.txid,
      pool: "orchard",
      outindex: note.outindex,
      confirmations: this.confirmationsOf(note.txid),
      account_uuid: this.options.accountUuid,
      address: this.options.address,
      value: Number(note.valueZat) / 1e8,
      valueZat: Number(note.valueZat),
      memo: note.memoHex,
      is_watch_only: false,
      walletInternal: note.walletInternal,
    }));
  }

  /// Spends the oldest spendable notes that cover the payments and the fee, and keeps the rest as change.
  async sendMany(fromAddress: string, payments: Payment[], privacyPolicy?: PrivacyPolicy): Promise<string> {
    if (fromAddress !== this.options.address) throw new ZalletRpcError("z_sendmany", -5, "Invalid from address");
    const needed = payments.reduce((sum, payment) => sum + payment.amountZat, 0n) + this.options.txFeeZat;
    const chosen: FakeNote[] = [];
    let total = 0n;
    for (const note of this.notes) {
      if (total >= needed) break;
      const required = note.walletInternal ? TRUSTED_CONFIRMATIONS : UNTRUSTED_CONFIRMATIONS;
      if (this.confirmationsOf(note.txid) < required) continue;
      chosen.push(note);
      total += note.valueZat;
    }
    if (total < needed) {
      throw new ZalletRpcError("z_sendmany", -6, `Insufficient funds: ${total} zat spendable, ${needed} needed`);
    }

    this.notes = this.notes.filter((note) => !chosen.includes(note));
    const txid = randomBytes(32).toString("hex");
    this.minedAt.set(txid, null);
    if (total > needed) {
      this.notes.push({ txid, outindex: payments.length, valueZat: total - needed, memoHex: NO_MEMO_HEX, walletInternal: true });
    }
    this.sent.push({ txid, payments, privacyPolicy });
    const operationId = `opid-${txid.slice(0, 16)}`;
    this.operations.set(operationId, txid);
    return operationId;
  }

  async waitForOperation(operationId: string): Promise<string[]> {
    const txid = this.operations.get(operationId);
    if (!txid) throw new Error(`Zallet operation ${operationId} not found`);
    return [txid];
  }

  /// Accepts anything shaped like a unified address; the real check needs Zallet.
  async payoutAddressProblem(address: string): Promise<string | null> {
    return /^u[a-z0-9]{2,}$/.test(address) ? null : "not a unified address with a shielded receiver";
  }

  async transactionConfirmations(txid: string): Promise<number> {
    return this.confirmationsOf(txid);
  }

  async pendingChangeZat(txid: string, accountUuid: string): Promise<bigint | null> {
    if (accountUuid !== this.options.accountUuid || this.minedAt.get(txid) !== null) return null;
    return this.notes.filter((note) => note.txid === txid && note.walletInternal).reduce((sum, note) => sum + note.valueZat, 0n);
  }

  /// A received note's memo, still readable after the note is spent.
  async outputMemo(txid: string, _pool: string, outputIndex: number, accountUuid: string): Promise<string | null> {
    if (accountUuid !== this.options.accountUuid) return null;
    return this.receivedMemos.get(`${txid}:${outputIndex}`) ?? null;
  }
}
