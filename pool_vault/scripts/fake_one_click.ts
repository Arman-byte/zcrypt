// A stand-in for NEAR Intents' 1Click API, for the playground only.

import * as http from "http";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import * as path from "path";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import {
  ONE_CLICK_ZEC_ON_SOLANA,
  ONE_CLICK_ZEC_ON_ZCASH,
  OneClickQuote,
  OneClickQuoteRequest,
  OneClickQuoteResponse,
  OneClickStatus,
  oneClickSignedMessage,
} from "./one_click";
import { ZalletClient, ZalletOperationFailedError } from "../federation/zallet";

const SOLANA_PAYOUT_FEE_ZAT = 23_320n;
const ZCASH_PAYOUT_FEE_ZAT = 32_000n;
const DEPOSIT_VALID_MS = 3 * 24 * 60 * 60 * 1000;
/// 1Click's fee on a swap, in bps: what it charges without a partner key.
const SWAP_FEE_BPS = 25n;

const EXIT_ORIGINS: Record<string, { mint: PublicKey | null; decimals: number; usd: number; label: string }> = {
  [ONE_CLICK_ZEC_ON_SOLANA]: { mint: null, decimals: 8, usd: 1350, label: "ZEC" },
  "nep141:sol.omft.near": { mint: null, decimals: 9, usd: 104, label: "SOL" },
  "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near": {
    mint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    decimals: 6,
    usd: 1,
    label: "USDC",
  },
};
const ZEC_USD = EXIT_ORIGINS[ONE_CLICK_ZEC_ON_SOLANA].usd;
const ZEC_DECIMALS = 8;

/// ZIP 317's fee per logical action.
const ZIP317_MARGINAL_FEE_ZAT = 5_000n;
const ZCASH_RETRY_MS = 30 * 60_000;
const ZCASH_RETRY_EVERY_MS = 60_000;
const ZCASH_RETRY_GAP_MS = 15_000;
const PAYOUT_RETRY_MS = 10 * 60_000;
/// Every send leaves `minconf` to Zallet (ZIP 315).
const TRANSPARENT_MINCONF = null;
const KEEP_AFTER_DEADLINE_MS = 24 * 60 * 60 * 1000;

interface Deposit {
  request: OneClickQuoteRequest;
  quote: OneClickQuote;
  status: OneClickStatus;
  /// The way out: the deposit address's key, so a short send can be refunded.
  exitKey?: Keypair;
  watching?: Promise<void>;
  /// With real Zcash: when a refund or payout first failed, while retrying, and when to try again.
  failingSince?: number;
  retryAt?: number;
  /// With real Zcash: the Zallet operation of a send still being waited on.
  pendingOp?: { kind: "refund" | "sweep" | "payout"; id: string };
  /// The way in, paid out: since when the sweep into the float has been tried.
  sweepSince?: number;
  /// The way out: what arrived on Solana, kept so the TAZ is still paid once that chain is gone.
  received?: string;
  paid?: boolean;
}

/// A deposit as the state file holds it.
type SavedDeposit = Omit<Deposit, "exitKey" | "watching" | "retryAt"> & { exitSecret?: string };

/// The real-Zcash side of the testnet stand-in.
export interface StandInZcash {
  wallet: ZalletClient;
  accountUuid: string;
  /// The account's address payouts are sent from, and deposits swept into.
  floatAddress: string;
  /// Confirmations a deposit needs before it is paid out on Solana.
  minConfirmations: number;
  /// The playground's user wallet, which `pay` sends from.
  payer?: { wallet: ZalletClient; fromAddress: string; accountUuid?: string };
}

export class FakeOneClick {
  readonly managerPubkey: string;
  private readonly deposits = new Map<string, Deposit>();

  constructor(
    private readonly options: {
      connection: Connection;
      /// Pays the ZEC out on Solana — NEAR's side of the swap.
      treasury: Keypair;
      zecMint: PublicKey;
      /// The ed25519 seed quotes are signed with.
      managerSeed?: Uint8Array;
      /// How long each step takes after `pay`, in ms: seen, then paid out.
      stepMs?: number;
      /// Real testnet Zcash in place of the playground's pretend sends.
      zcash?: StandInZcash;
      /// With `zcash`: where deposits and the signing key are kept across restarts.
      statePath?: string;
      log?: (message: string) => void;
    }
  ) {
    const saved = options.zcash && options.statePath ? this.load(options.statePath) : null;
    this.managerSeed = options.managerSeed ?? saved?.managerSeed ?? randomBytes(32);
    this.managerPubkey = `ed25519:${bs58.encode(ed25519.getPublicKey(this.managerSeed))}`;
    if (options.zcash) {
      setInterval(() => void this.tick(), ZCASH_RETRY_EVERY_MS).unref();
      this.save();
    }
  }

  private readonly managerSeed: Uint8Array;

  /// The state file's deposits, back in the map, and its signing key.
  private load(statePath: string): { managerSeed: Uint8Array } | null {
    if (!existsSync(statePath)) return null;
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { managerSeed: string; deposits: SavedDeposit[] };
    for (const { exitSecret, ...saved } of state.deposits) {
      const deposit: Deposit = { ...saved, exitKey: exitSecret ? Keypair.fromSecretKey(bs58.decode(exitSecret)) : undefined };
      if (!deposit.exitKey && deposit.status === "PROCESSING") deposit.status = "KNOWN_DEPOSIT_TX";
      this.deposits.set(deposit.quote.depositAddress!, deposit);
    }
    const open = [...this.deposits.values()].filter((deposit) => !finished(deposit)).length;
    this.options.log?.(`1Click (stand-in): picked up ${this.deposits.size} deposit(s) from ${statePath}, ${open} still open`);
    return { managerSeed: Buffer.from(state.managerSeed, "hex") };
  }

  /// Writes every deposit worth keeping to the state file, whole or not at all.
  private save(): void {
    const statePath = this.options.statePath;
    if (!this.options.zcash || !statePath) return;
    const now = Date.now();
    for (const [address, deposit] of this.deposits) {
      const dropAfter = Date.parse(deposit.quote.deadline) + KEEP_AFTER_DEADLINE_MS;
      if ((finished(deposit) || deposit.status === "PENDING_DEPOSIT") && now > dropAfter) this.deposits.delete(address);
    }
    const deposits: SavedDeposit[] = [...this.deposits.values()].map(({ exitKey, watching: _watching, retryAt: _retryAt, ...rest }) => ({
      ...rest,
      ...(exitKey ? { exitSecret: bs58.encode(exitKey.secretKey) } : {}),
    }));
    mkdirSync(path.dirname(statePath), { recursive: true });
    const temporary = `${statePath}.tmp`;
    // Exit keys and the signing key: testnet only, but still the owner's alone.
    writeFileSync(temporary, JSON.stringify({ managerSeed: Buffer.from(this.managerSeed).toString("hex"), deposits }, null, 2), { mode: 0o600 });
    renameSync(temporary, statePath);
  }

  private async tick(): Promise<void> {
    for (const [address, deposit] of this.deposits) {
      try {
        if (!finished(deposit)) await this.status(address);
        if (deposit.sweepSince !== undefined) await this.sweep(deposit);
      } catch (err) {
        this.options.log?.(`1Click (stand-in): checking ${address} failed: ${message(err)}`);
      }
    }
  }

  async quote(request: OneClickQuoteRequest): Promise<OneClickQuoteResponse> {
    if (EXIT_ORIGINS[request.originAsset] && request.destinationAsset === ONE_CLICK_ZEC_ON_ZCASH) {
      return this.exitQuote(request);
    }
    if (request.originAsset !== ONE_CLICK_ZEC_ON_ZCASH || request.destinationAsset !== ONE_CLICK_ZEC_ON_SOLANA) {
      throw new FakeOneClickError(400, "the playground's 1Click only swaps ZEC between Zcash and Solana");
    }
    if (request.swapType !== "EXACT_OUTPUT") throw new FakeOneClickError(400, "the playground's 1Click only quotes EXACT_OUTPUT");
    if (!/^\d+$/.test(request.amount)) throw new FakeOneClickError(400, "amount must be an integer");
    try {
      new PublicKey(request.recipient);
    } catch {
      throw new FakeOneClickError(400, "recipient is not valid");
    }
    await this.checkZcashAddress(request.refundTo, "refundTo");
    const amountOut = BigInt(request.amount);
    const minAmountIn = amountOut + SOLANA_PAYOUT_FEE_ZAT;
    const amountIn = minAmountIn + (amountOut * BigInt(request.slippageTolerance)) / 10_000n;
    const deadline = new Date(Date.now() + DEPOSIT_VALID_MS).toISOString();
    const quote: OneClickQuote = {
      amountIn: amountIn.toString(),
      amountInFormatted: formatted(amountIn),
      amountInUsd: "0",
      minAmountIn: minAmountIn.toString(),
      amountOut: amountOut.toString(),
      amountOutFormatted: formatted(amountOut),
      amountOutUsd: "0",
      minAmountOut: amountOut.toString(),
      timeEstimate: 30,
      refundFee: ZCASH_PAYOUT_FEE_ZAT.toString(),
      withdrawFee: SOLANA_PAYOUT_FEE_ZAT.toString(),
      deadline,
      timeWhenInactive: deadline,
      depositAddress: this.options.zcash ? await this.freshDepositAddress() : fakeTransparentAddress(),
    };
    this.deposits.set(quote.depositAddress!, { request, quote, status: "PENDING_DEPOSIT" });
    this.save();
    this.options.log?.(`1Click (fake): quote ${formatted(amountIn)} ZEC → ${formatted(amountOut)} ZEC to ${request.recipient}, deposit at ${quote.depositAddress}`);
    return this.signed(request, quote);
  }

  private async exitQuote(request: OneClickQuoteRequest): Promise<OneClickQuoteResponse> {
    const origin = EXIT_ORIGINS[request.originAsset];
    if (request.swapType !== "EXACT_INPUT") throw new FakeOneClickError(400, "the playground's 1Click quotes exits EXACT_INPUT");
    if (!/^\d+$/.test(request.amount)) throw new FakeOneClickError(400, "amount must be an integer");
    try {
      new PublicKey(request.refundTo);
    } catch {
      throw new FakeOneClickError(400, "refundTo is not valid");
    }
    if (!/^u/.test(request.recipient)) throw new FakeOneClickError(400, "recipient is not valid");
    await this.checkZcashAddress(request.recipient, "recipient");
    const amountIn = BigInt(request.amount);
    const usdIn = (Number(amountIn) / 10 ** origin.decimals) * origin.usd;
    const swapped =
      origin.label === "ZEC"
        ? amountIn
        : (BigInt(Math.floor((usdIn / ZEC_USD) * 1e8)) * (10_000n - SWAP_FEE_BPS)) / 10_000n;
    if (swapped <= ZCASH_PAYOUT_FEE_ZAT) throw new FakeOneClickError(400, "amount is too low");
    const amountOut = swapped - ZCASH_PAYOUT_FEE_ZAT;
    const usd = (zat: bigint) => ((Number(zat) / 1e8) * ZEC_USD).toFixed(6);
    const minAmountOut = amountOut - (amountOut * BigInt(request.slippageTolerance)) / 10_000n;
    const deadline = new Date(Date.now() + DEPOSIT_VALID_MS).toISOString();
    const exitKey = Keypair.generate();
    const quote: OneClickQuote = {
      amountIn: amountIn.toString(),
      amountInFormatted: formatted(amountIn, origin.decimals),
      amountInUsd: usdIn.toFixed(6),
      minAmountIn: amountIn.toString(),
      amountOut: amountOut.toString(),
      amountOutFormatted: formatted(amountOut),
      amountOutUsd: usd(amountOut),
      minAmountOut: minAmountOut.toString(),
      timeEstimate: 30,
      refundFee: SOLANA_PAYOUT_FEE_ZAT.toString(),
      withdrawFee: ZCASH_PAYOUT_FEE_ZAT.toString(),
      deadline,
      timeWhenInactive: deadline,
      depositAddress: exitKey.publicKey.toBase58(),
    };
    this.deposits.set(quote.depositAddress!, { request, quote, status: "PENDING_DEPOSIT", exitKey });
    this.save();
    this.options.log?.(
      `1Click (fake): exit quote ${formatted(amountIn, origin.decimals)} ${origin.label} → ${formatted(amountOut)} ZEC to ${request.recipient}, deposit at ${quote.depositAddress}`
    );
    return this.signed(request, quote);
  }

  private signed(request: OneClickQuoteRequest, quote: OneClickQuote): OneClickQuoteResponse {
    const unsigned = { quote, quoteRequest: request, timestamp: new Date().toISOString(), correlationId: randomBytes(16).toString("hex") };
    const signature = `ed25519:${bs58.encode(ed25519.sign(oneClickSignedMessage(unsigned), this.managerSeed))}`;
    return { ...unsigned, signature };
  }

  async status(depositAddress: string): Promise<{ status: OneClickStatus }> {
    const deposit = this.deposits.get(depositAddress);
    if (!deposit) throw new FakeOneClickError(404, "deposit address not found");
    const zcash = Boolean(this.options.zcash);
    if (deposit.exitKey && (deposit.status === "PENDING_DEPOSIT" || (zcash && deposit.status === "PROCESSING"))) {
      await this.once(deposit, () => this.watchExit(deposit));
    }
    if (!deposit.exitKey && zcash && ["PENDING_DEPOSIT", "KNOWN_DEPOSIT_TX", "INCOMPLETE_DEPOSIT"].includes(deposit.status)) {
      await this.once(deposit, () => this.watchZcashDeposit(deposit));
    }
    return { status: deposit.status };
  }

  /// Runs `check` unless one for this deposit is already running, and waits for whichever is.
  private async once(deposit: Deposit, check: () => Promise<void>): Promise<void> {
    if (!deposit.watching) {
      deposit.watching = check().finally(() => {
        deposit.watching = undefined;
        this.save();
      });
    }
    await deposit.watching;
  }

  private async checkZcashAddress(address: string, field: string): Promise<void> {
    const zcash = this.options.zcash;
    if (!zcash) return;
    const problem = await zcash.wallet.payoutAddressProblem(address);
    if (problem) throw new FakeOneClickError(400, `${field} is not valid: ${problem}`);
  }

  private async freshDepositAddress(): Promise<string> {
    const { wallet, accountUuid } = this.options.zcash!;
    const accounts = await wallet.call<{ account_uuid: string; addresses?: { diversifier_index: number }[] }[]>("z_listaccounts", []);
    const account = accounts.find((candidate) => candidate.account_uuid === accountUuid);
    if (!account) throw new Error(`the stand-in's Zcash account ${accountUuid} is gone`);
    const index = Math.max(0, ...(account.addresses ?? []).map((address) => address.diversifier_index)) + 1;
    const { address } = await wallet.call<{ address: string }>("z_getaddressforaccount", [accountUuid, ["p2pkh", "orchard"], index]);
    const { p2pkh } = await wallet.listUnifiedReceivers(address);
    if (!p2pkh) throw new Error(`Zallet gave no transparent receiver at index ${index}`);
    return p2pkh;
  }

  /// What has arrived on Zcash at a deposit address.
  private async watchZcashDeposit(deposit: Deposit): Promise<void> {
    const zcash = this.options.zcash!;
    const log = this.options.log ?? (() => undefined);
    const depositAddress = deposit.quote.depositAddress!;
    if (deposit.status === "INCOMPLETE_DEPOSIT" && deposit.pendingOp) {
      return Date.now() < (deposit.retryAt ?? 0) ? undefined : this.refundOnZcash(deposit, 0n);
    }
    const outputs = (await zcash.wallet.listUnspent(0)).filter((output) => output.address === depositAddress);
    if (outputs.length === 0) return;
    const arrived = outputs.reduce((sum, output) => sum + BigInt(output.valueZat), 0n);
    if (deposit.status === "INCOMPLETE_DEPOSIT") return Date.now() < (deposit.retryAt ?? 0) ? undefined : this.refundOnZcash(deposit, arrived);
    deposit.status = "KNOWN_DEPOSIT_TX";
    if (Math.min(...outputs.map((output) => output.confirmations)) < zcash.minConfirmations) return;

    if (arrived < BigInt(deposit.quote.minAmountIn)) {
      deposit.status = "INCOMPLETE_DEPOSIT";
      log(`1Click (stand-in): ${formatted(arrived)} TAZ at ${depositAddress} is short — refunding to ${deposit.request.refundTo}`);
      return this.refundOnZcash(deposit, arrived);
    }

    deposit.status = "PROCESSING";
    try {
      const signature = await this.payOut(new PublicKey(deposit.request.recipient), BigInt(deposit.quote.amountOut));
      deposit.status = "SUCCESS";
      log(`1Click (stand-in): ${formatted(arrived)} TAZ at ${depositAddress} → paid ${deposit.quote.amountOutFormatted} ZEC to ${deposit.request.recipient} (${signature})`);
    } catch (err) {
      deposit.status = "FAILED";
      log(`1Click (stand-in): payout to ${deposit.request.recipient} failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // Into the float that pays exits, so what comes in pays what goes out.
    deposit.sweepSince = Date.now();
    this.save();
    void this.sweep(deposit);
  }

  /// A paid-out deposit's TAZ, into the float — what is at its address now, less the ZIP 317 fee.
  private async sweep(deposit: Deposit): Promise<void> {
    // The timer's retry and the first try mustn't overlap.
    if (this.sweeping.has(deposit)) return;
    this.sweeping.add(deposit);
    try {
      await this.trySweep(deposit);
    } finally {
      this.sweeping.delete(deposit);
    }
  }

  private readonly sweeping = new Set<Deposit>();

  private async trySweep(deposit: Deposit): Promise<void> {
    const zcash = this.options.zcash!;
    const log = this.options.log ?? (() => undefined);
    const depositAddress = deposit.quote.depositAddress!;
    try {
      let txid: string;
      if (deposit.pendingOp) {
        txid = await this.sendZcash(deposit, "sweep", depositAddress, zcash.floatAddress, 0n);
      } else {
        // Missing while a refused send still holds the output, until it expires.
        const outputs = (await zcash.wallet.listUnspent(0)).filter((output) => output.address === depositAddress);
        if (outputs.length === 0) throw new Error("nothing spendable at the deposit address yet");
        const arrived = outputs.reduce((sum, output) => sum + BigInt(output.valueZat), 0n);
        const fee = ZIP317_MARGINAL_FEE_ZAT * BigInt(outputs.length + 2);
        txid = await this.sendZcash(deposit, "sweep", depositAddress, zcash.floatAddress, arrived - fee, "AllowRevealedSenders");
      }
      deposit.sweepSince = undefined;
      log(`1Click (stand-in): swept ${depositAddress} into the float in ${txid}`);
    } catch (err) {
      const giveUp = Date.now() - deposit.sweepSince! > ZCASH_RETRY_MS && !deposit.pendingOp;
      if (giveUp) deposit.sweepSince = undefined;
      log(`1Click (stand-in): sweeping ${depositAddress} into the float failed${giveUp ? ", giving up" : ", will retry"}: ${message(err)}`);
    }
    this.save();
  }

  /// A short deposit's refund: what arrived, less 1Click's refund fee, to `refundTo`.
  private async refundOnZcash(deposit: Deposit, arrived: bigint): Promise<void> {
    const log = this.options.log ?? (() => undefined);
    const depositAddress = deposit.quote.depositAddress!;
    try {
      // With a send under way the amount is already fixed; it isn't used.
      const refund = deposit.pendingOp ? 0n : arrived - ZCASH_PAYOUT_FEE_ZAT;
      if (!deposit.pendingOp && refund <= 0n) throw new Error("less than the refund fee arrived");
      const txid = await this.sendZcash(deposit, "refund", depositAddress, deposit.request.refundTo, refund, "AllowRevealedSenders");
      deposit.status = "REFUNDED";
      log(`1Click (stand-in): refunded ${refund > 0n ? `${formatted(refund)} TAZ ` : ""}from ${depositAddress} in ${txid}`);
    } catch (err) {
      deposit.failingSince ??= Date.now();
      deposit.retryAt = Date.now() + ZCASH_RETRY_GAP_MS;
      const giveUp = Date.now() - deposit.failingSince > ZCASH_RETRY_MS && !deposit.pendingOp;
      if (giveUp) deposit.status = "FAILED";
      log(`1Click (stand-in): refund from ${depositAddress} failed${giveUp ? ", giving up" : ", will retry"}: ${message(err)}`);
    }
  }

  /// One Zcash send for a deposit, waited for: its txid.
  private async sendZcash(
    deposit: Deposit,
    kind: "refund" | "sweep" | "payout",
    from: string,
    to: string,
    amountZat: bigint,
    privacyPolicy?: "AllowRevealedSenders"
  ): Promise<string> {
    const { wallet } = this.options.zcash!;
    if (deposit.pendingOp && deposit.pendingOp.kind !== kind) {
      throw new Error(`a ${deposit.pendingOp.kind} (Zallet operation ${deposit.pendingOp.id}) is still unresolved`);
    }
    if (!deposit.pendingOp) {
      deposit.pendingOp = { kind, id: await wallet.sendMany(from, [{ address: to, amountZat }], privacyPolicy, TRANSPARENT_MINCONF) };
      this.save();
    }
    try {
      const [txid] = await wallet.waitForOperation(deposit.pendingOp.id);
      deposit.pendingOp = undefined;
      return txid;
    } catch (err) {
      if (err instanceof ZalletOperationFailedError) deposit.pendingOp = undefined;
      else {
        this.options.log?.(
          `1Click (stand-in): ${kind} from ${from} (Zallet operation ${deposit.pendingOp.id}) has an unknown outcome — ` +
            `not sending again; if it stays unknown, check Zallet and edit ${this.options.statePath ?? "the deposit"} by hand`
        );
      }
      throw err;
    } finally {
      this.save();
    }
  }

  private async watchExit(deposit: Deposit): Promise<void> {
    const { connection, zecMint, treasury } = this.options;
    const owner = deposit.exitKey!;
    const origin = EXIT_ORIGINS[deposit.request.originAsset];
    const mint = origin.label === "ZEC" ? zecMint : origin.mint;
    // Native SOL arrives as lamports on the address itself; a token, in its associated account.
    const account = mint ? getAssociatedTokenAddressSync(mint, owner.publicKey, true) : owner.publicKey;
    const onChain = async () => {
      if (!mint) return BigInt(await connection.getBalance(owner.publicKey, "confirmed"));
      const info = await connection.getAccountInfo(account, "confirmed");
      return info ? unpackAccount(account, info).amount : 0n;
    };
    const arrived = deposit.received ? BigInt(deposit.received) : await onChain();
    if (arrived === 0n) return;
    const log = this.options.log ?? (() => undefined);
    const what = `${formatted(arrived, origin.decimals)} ${origin.label}`;
    const zcash = this.options.zcash;
    if (arrived >= BigInt(deposit.quote.amountIn) && !zcash) {
      deposit.status = "SUCCESS";
      log(`1Click (fake): ${what} arrived at ${owner.publicKey.toBase58()} — would pay ${deposit.quote.amountOutFormatted} ZEC to ${deposit.request.recipient} on Zcash`);
      return;
    }
    if (arrived >= BigInt(deposit.quote.amountIn) && zcash) {
      if (Date.now() < (deposit.retryAt ?? 0)) return;
      deposit.status = "PROCESSING";
      deposit.received = arrived.toString();
      try {
        const txid = await this.sendZcash(deposit, "payout", zcash.floatAddress, deposit.request.recipient, BigInt(deposit.quote.amountOut));
        deposit.status = "SUCCESS";
        log(`1Click (stand-in): ${what} arrived at ${owner.publicKey.toBase58()} — paid ${deposit.quote.amountOutFormatted} TAZ to ${deposit.request.recipient} in ${txid}`);
        return;
      } catch (err) {
        deposit.failingSince ??= Date.now();
        deposit.retryAt = Date.now() + ZCASH_RETRY_GAP_MS;
        // A payout that may have gone out is never refunded as well.
        if (Date.now() - deposit.failingSince < PAYOUT_RETRY_MS || deposit.pendingOp) {
          log(`1Click (stand-in): paying ${deposit.request.recipient} failed, will retry: ${message(err)}`);
          return;
        }
        log(`1Click (stand-in): paying ${deposit.request.recipient} failed (${message(err)}) — refunding on Solana`);
      }
    } else {
      log(`1Click (fake): ${what} at ${owner.publicKey.toBase58()} is short — refunding to ${deposit.request.refundTo}`);
    }
    deposit.status = "INCOMPLETE_DEPOSIT";
    try {
      const refundTo = new PublicKey(deposit.request.refundTo);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const transaction = new Transaction({ feePayer: treasury.publicKey, blockhash, lastValidBlockHeight });
      if (mint) {
        const to = getAssociatedTokenAddressSync(mint, refundTo, true);
        transaction.add(
          createAssociatedTokenAccountIdempotentInstruction(treasury.publicKey, to, refundTo, mint),
          createTransferCheckedInstruction(account, mint, to, owner.publicKey, arrived, origin.decimals)
        );
      } else {
        transaction.add(SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: refundTo, lamports: arrived }));
      }
      transaction.sign(treasury, owner);
      const signature = await connection.sendRawTransaction(transaction.serialize());
      await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      deposit.status = "REFUNDED";
    } catch (err) {
      deposit.status = "FAILED";
      log(`1Click (fake): refund from ${owner.publicKey.toBase58()} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /// The user's Zcash send to `depositAddress`, of `amountZat` (the quote's amountIn when left out).
  async pay(depositAddress: string, amountZat?: bigint): Promise<{ status: OneClickStatus }> {
    const deposit = this.deposits.get(depositAddress);
    if (!deposit) throw new FakeOneClickError(404, "deposit address not found");
    if (deposit.exitKey) throw new FakeOneClickError(409, "an exit is paid on Solana itself, not by hand");
    if (deposit.status !== "PENDING_DEPOSIT") throw new FakeOneClickError(409, `already ${deposit.status}`);
    if (deposit.paid) throw new FakeOneClickError(409, "already sent");
    const sent = amountZat ?? BigInt(deposit.quote.amountIn);
    const zcash = this.options.zcash;
    if (zcash) {
      // A real send, from the playground's user wallet; `status` sees it land.
      if (!zcash.payer) throw new FakeOneClickError(409, "send it from your Zcash wallet — this stand-in has no wallet to send from");
      const { wallet, fromAddress } = zcash.payer;
      deposit.paid = true;
      this.save();
      let operation: string;
      try {
        operation = await wallet.sendMany(fromAddress, [{ address: depositAddress, amountZat: sent }], "AllowRevealedRecipients");
      } catch (err) {
        // Refused: nothing went out, so it may be sent again.
        deposit.paid = false;
        this.save();
        throw err;
      }
      let txid: string;
      try {
        [txid] = await wallet.waitForOperation(operation);
      } catch (err) {
        if (err instanceof ZalletOperationFailedError) {
          deposit.paid = false;
          this.save();
        }
        throw err;
      }
      this.options.log?.(`1Click (stand-in): the playground user sent ${formatted(sent)} TAZ to ${depositAddress} in ${txid}`);
      return { status: deposit.status };
    }
    deposit.paid = true;
    const step = this.options.stepMs ?? 5_000;
    const log = this.options.log ?? (() => undefined);
    if (sent < BigInt(deposit.quote.minAmountIn)) {
      deposit.status = "INCOMPLETE_DEPOSIT";
      log(`1Click (fake): ${formatted(sent)} ZEC to ${depositAddress} is short — refunding to ${deposit.request.refundTo}`);
      setTimeout(() => (deposit.status = "REFUNDED"), 2 * step).unref();
      return { status: deposit.status };
    }
    deposit.status = "KNOWN_DEPOSIT_TX";
    void (async () => {
      await sleep(step);
      deposit.status = "PROCESSING";
      await sleep(step);
      try {
        const signature = await this.payOut(new PublicKey(deposit.request.recipient), BigInt(deposit.quote.amountOut));
        deposit.status = "SUCCESS";
        log(`1Click (fake): paid ${deposit.quote.amountOutFormatted} ZEC to ${deposit.request.recipient} (${signature})`);
      } catch (err) {
        deposit.status = "FAILED";
        log(`1Click (fake): payout to ${deposit.request.recipient} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return { status: deposit.status };
  }

  async payerSpendableZat(): Promise<bigint | null> {
    const payer = this.options.zcash?.payer;
    if (!payer?.accountUuid) return null;
    const balance = (await payer.wallet.getBalanceForAccount(payer.accountUuid)) as { pools?: Record<string, { valueZat: number }> };
    return Object.values(balance.pools ?? {}).reduce((sum, pool) => sum + BigInt(pool.valueZat), 0n);
  }

  payable(depositAddress: string): bigint | null {
    const deposit = this.deposits.get(depositAddress);
    if (!deposit || deposit.exitKey || deposit.paid || deposit.status !== "PENDING_DEPOSIT") return null;
    return BigInt(deposit.quote.amountIn);
  }

  private async payOut(recipient: PublicKey, amount: bigint): Promise<string> {
    const { connection, treasury, zecMint } = this.options;
    const from = getAssociatedTokenAddressSync(zecMint, treasury.publicKey);
    const to = getAssociatedTokenAddressSync(zecMint, recipient, true);
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const transaction = new Transaction({ feePayer: treasury.publicKey, blockhash, lastValidBlockHeight }).add(
      createAssociatedTokenAccountIdempotentInstruction(treasury.publicKey, to, recipient, zecMint),
      createTransferCheckedInstruction(from, zecMint, to, treasury.publicKey, amount, ZEC_DECIMALS)
    );
    transaction.sign(treasury);
    const signature = await connection.sendRawTransaction(transaction.serialize());
    const result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (result.value.err) throw new Error(JSON.stringify(result.value.err));
    return signature;
  }
}

export class FakeOneClickError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function createFakeOneClickServer(fake: FakeOneClick): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        if (req.method === "POST" && url.pathname === "/v0/quote") return answer(200, await fake.quote(body));
        if (req.method === "GET" && url.pathname === "/v0/status") {
          return answer(200, await fake.status(url.searchParams.get("depositAddress") ?? ""));
        }
        if (req.method === "POST" && url.pathname === "/playground/pay") {
          const amount = typeof body.amountZat === "string" && /^\d+$/.test(body.amountZat) ? BigInt(body.amountZat) : undefined;
          return answer(200, await fake.pay(String(body.depositAddress ?? ""), amount));
        }
        answer(404, { message: "not found" });
      } catch (err) {
        const status = err instanceof FakeOneClickError ? err.status : 400;
        answer(status, { message: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}

/// A t1-shaped address: base58, 35 characters. Nothing on Zcash.
function fakeTransparentAddress(): string {
  let address = "t1";
  while (address.length < 35) address += bs58.encode(randomBytes(32));
  return address.slice(0, 35);
}

function formatted(units: bigint, decimals = 8): string {
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const fraction = (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/// Done with: nothing left to pay, refund or wait for.
const finished = (deposit: Deposit) => ["SUCCESS", "REFUNDED", "FAILED"].includes(deposit.status);

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
