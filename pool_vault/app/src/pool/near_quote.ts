import type { NearRouteInfo, RelayerClient } from "../api/relayer";
import {
  OneClickQuote,
  OneClickStatus,
  maxAmountInFor,
  ONE_CLICK_ON_SOLANA,
  oneClickExitQuoteProblem,
  oneClickQuoteProblem,
} from "@repo/scripts/one_click";

const COUNTER_KEY = "near-inbound-next";

export interface InboundQuote {
  index: number;
  recipient: string;
  sizeZat: bigint;
  depositAddress: string;
  /// What to send, in zatoshi: the note, the shield fee and 1Click's fee.
  amountInZat: bigint;
  deadline: string | null;
  /// 1Click's estimate of the whole swap, in seconds.
  timeEstimate: number | null;
  /// The demo's faucet has paid it for the tester (src/demo.ts).
  sentByDemo?: boolean;
}

export async function requestInboundQuote(options: {
  session: { stealthWallets(indices: number[], purpose: "inbound"): Promise<{ destination: string }[]> };
  relayer: Pick<RelayerClient, "nearQuote">;
  near: NearRouteInfo;
  index: number;
  sizeZat: bigint;
  refundTo: string;
  managerPubkey?: string;
}): Promise<InboundQuote> {
  const { session, relayer, near, index, sizeZat, managerPubkey } = options;
  if (!near.sizesZat.includes(sizeZat.toString())) throw new Error("pick one of the common note sizes");
  const refundTo = options.refundTo.trim();
  const [wallet] = await session.stealthWallets([index], "inbound");
  const amountOut = sizeZat + BigInt(near.shieldFeeZat);
  const response = await relayer.nearQuote({ sizeZat: sizeZat.toString(), recipient: wallet.destination, refundTo });
  const problem = oneClickQuoteProblem(
    response,
    { recipient: wallet.destination, refundTo, amountOut, maxAmountIn: maxAmountInFor(amountOut) },
    managerPubkey
  );
  if (problem) throw new Error(`Not showing this deposit address: ${problem}.`);
  markInboundUsed(index);
  const quote: OneClickQuote = response.quote;
  return {
    index,
    recipient: wallet.destination,
    sizeZat,
    depositAddress: quote.depositAddress!,
    amountInZat: BigInt(quote.amountIn),
    deadline: quote.deadline ?? quote.timeWhenInactive ?? null,
    timeEstimate: quote.timeEstimate ?? null,
  };
}

export interface ExitQuote {
  depositAddress: string;
  amountIn: bigint;
  /// What 1Click expects to pay out on Zcash, and the least it may, in zatoshi.
  amountOutZat: bigint;
  minAmountOutZat: bigint;
  timeEstimate: number | null;
}

export async function requestExitQuote(options: {
  relayer: Pick<RelayerClient, "nearExitQuote">;
  /// The pool token leaving: ZEC, or SOL or USDC for 1Click to swap.
  mint: string;
  amount: bigint;
  recipient: string;
  /// The stealth wallet: where a refund goes.
  refundTo: string;
  managerPubkey?: string;
}): Promise<ExitQuote> {
  const { relayer, mint, amount, refundTo, managerPubkey } = options;
  const origin = ONE_CLICK_ON_SOLANA[mint];
  if (!origin) throw new Error("only ZEC, SOL and USDC leave through NEAR Intents");
  const recipient = options.recipient.trim();
  const response = await relayer.nearExitQuote({ mint, amount: amount.toString(), recipient, refundTo });
  const problem = oneClickExitQuoteProblem(response, { originAsset: origin.assetId, recipient, refundTo, amountIn: amount }, managerPubkey);
  if (problem) throw new Error(`Not paying this deposit address: ${problem}.`);
  return {
    depositAddress: response.quote.depositAddress!,
    amountIn: amount,
    amountOutZat: BigInt(response.quote.amountOut),
    minAmountOutZat: BigInt(response.quote.minAmountOut),
    timeEstimate: response.quote.timeEstimate ?? null,
  };
}

/// Where a refund goes if 1Click can't complete the swap.
export function refundAddressProblem(address: string, prefixes: string[] = ["u1"]): string | null {
  const trimmed = address.trim();
  if (trimmed === "") return "Enter a unified address of yours for a refund, in case the swap can't complete.";
  if (/[^a-z0-9]/.test(trimmed)) return "A unified address is lower-case letters and digits only — check for a stray space or line break.";
  if (!prefixes.some((prefix) => trimmed.startsWith(prefix))) {
    return `Use a unified address (${prefixes.map((prefix) => `${prefix}…`).join(", ")}) with an Orchard receiver, so a refund stays shielded.`;
  }
  if (trimmed.length < 60) return "That looks too short for a unified address.";
  return null;
}

/// 1Click's status in words, and whether it's still moving.
export function inboundStatus(status: OneClickStatus): { status: OneClickStatus; text: string; done: boolean; failed: boolean } {
  return { status, ...inboundStatusWords(status) };
}

function inboundStatusWords(status: OneClickStatus): { text: string; done: boolean; failed: boolean } {
  switch (status) {
    case "PENDING_DEPOSIT":
      return { text: "Waiting for your Zcash send.", done: false, failed: false };
    case "KNOWN_DEPOSIT_TX":
      return { text: "1Click has seen your send and is waiting for it to confirm.", done: false, failed: false };
    case "PROCESSING":
      return { text: "Confirmed on Zcash; NEAR is paying the ZEC out on Solana.", done: false, failed: false };
    case "SUCCESS":
      return { text: "Arrived on Solana.", done: true, failed: false };
    case "INCOMPLETE_DEPOSIT":
      return { text: "1Click received less than the amount asked for. It refunds to your address after the deadline, less its fee.", done: true, failed: true };
    case "REFUNDED":
      return { text: "1Click refunded your send to your refund address.", done: true, failed: true };
    case "FAILED":
      return { text: "1Click couldn't complete the swap; it refunds to your refund address.", done: true, failed: true };
  }
}

export function markInboundUsed(index: number): void {
  try {
    if (index + 1 > readCounter()) localStorage.setItem(COUNTER_KEY, String(index + 1));
  } catch {
  }
}

export function readCounter(): number {
  try {
    const value = Number(localStorage.getItem(COUNTER_KEY) ?? "0");
    return Number.isInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

const OPEN_QUOTE_KEY = "zcrypt.near-inbound-quote.v1";

type StoredQuote = Omit<InboundQuote, "sizeZat" | "amountInZat"> & { owner: string; sizeZat: string; amountInZat: string };

export function rememberInboundQuote(owner: string, quote: InboundQuote | null, storage: Pick<Storage, "setItem" | "removeItem"> = sessionStorage): void {
  try {
    if (!quote) return storage.removeItem(OPEN_QUOTE_KEY);
    const stored: StoredQuote = { ...quote, owner, sizeZat: quote.sizeZat.toString(), amountInZat: quote.amountInZat.toString() };
    storage.setItem(OPEN_QUOTE_KEY, JSON.stringify(stored));
  } catch {
    // Without storage the quote lasts as long as the page.
  }
}

/// This wallet's open deposit, if the tab kept one and its deadline hasn't passed.
export function rememberedInboundQuote(owner: string, now = Date.now(), storage: Pick<Storage, "getItem"> = sessionStorage): InboundQuote | null {
  try {
    const raw = storage.getItem(OPEN_QUOTE_KEY);
    if (!raw) return null;
    const { owner: storedOwner, ...stored } = JSON.parse(raw) as StoredQuote;
    if (storedOwner !== owner) return null;
    if (stored.deadline && Date.parse(stored.deadline) < now) return null;
    return { ...stored, sizeZat: BigInt(stored.sizeZat), amountInZat: BigInt(stored.amountInZat) };
  } catch {
    return null;
  }
}

const SENT_EXITS_KEY = "zcrypt.near-exits.v1";

/// After this the exit is left to the chain and 1Click's own explorer.
const SENT_EXIT_KEPT_MS = 24 * 3_600_000;

export interface SentExit {
  /// Whose exit, and from which asset's page.
  owner: string;
  assetId: number;
  /// The stealth wallet it left from, which a refund returns to.
  walletIndex: number;
  depositAddress: string;
  /// In the asset's base units, and the ZEC 1Click expects to pay out.
  amountIn: bigint;
  amountOutZat: bigint;
  signature: string;
  sentAt: number;
}

type StoredExit = Omit<SentExit, "amountIn" | "amountOutZat"> & { amountIn: string; amountOutZat: string };

function readExits(storage: Pick<Storage, "getItem">): StoredExit[] {
  const raw = storage.getItem(SENT_EXITS_KEY);
  return raw ? (JSON.parse(raw) as StoredExit[]) : [];
}

export function rememberExit(exit: SentExit, storage: Pick<Storage, "getItem" | "setItem"> = sessionStorage): void {
  try {
    const others = readExits(storage).filter((entry) => entry.depositAddress !== exit.depositAddress);
    const stored: StoredExit = { ...exit, amountIn: exit.amountIn.toString(), amountOutZat: exit.amountOutZat.toString() };
    storage.setItem(SENT_EXITS_KEY, JSON.stringify([...others, stored]));
  } catch {
    // Without storage the exit is followed as long as the tab is open.
  }
}

/// Done with: paid out, refunded, or given up on.
export function forgetExit(depositAddress: string, storage: Pick<Storage, "getItem" | "setItem"> = sessionStorage): void {
  try {
    const kept = readExits(storage).filter((entry) => entry.depositAddress !== depositAddress);
    storage.setItem(SENT_EXITS_KEY, JSON.stringify(kept));
  } catch {
    // Nothing kept, nothing to forget.
  }
}

/// This wallet's exits from `assetId` still being followed, newest last.
export function rememberedExits(
  owner: string,
  assetId: number,
  now = Date.now(),
  storage: Pick<Storage, "getItem"> = sessionStorage
): SentExit[] {
  try {
    return readExits(storage)
      .filter((entry) => entry.owner === owner && entry.assetId === assetId && now - entry.sentAt < SENT_EXIT_KEPT_MS)
      .map((entry) => ({ ...entry, amountIn: BigInt(entry.amountIn), amountOutZat: BigInt(entry.amountOutZat) }));
  } catch {
    return [];
  }
}

export function exitStatus(status: OneClickStatus): { status: OneClickStatus; text: string; done: boolean; failed: boolean } {
  return { status, ...exitStatusWords(status) };
}

function exitStatusWords(status: OneClickStatus): { text: string; done: boolean; failed: boolean } {
  switch (status) {
    case "PENDING_DEPOSIT":
      return { text: "Waiting for 1Click to see the ZEC arrive.", done: false, failed: false };
    case "KNOWN_DEPOSIT_TX":
    case "PROCESSING":
      return { text: "1Click has the ZEC; NEAR is paying it out on Zcash.", done: false, failed: false };
    case "SUCCESS":
      return { text: "Paid out to your Zcash address.", done: true, failed: false };
    case "INCOMPLETE_DEPOSIT":
      return { text: "1Click received less than the quote; it refunds to the stealth wallet, less its fee.", done: true, failed: true };
    case "REFUNDED":
      return { text: "1Click refunded the ZEC to the stealth wallet. Shield it again, or try the exit again.", done: true, failed: true };
    case "FAILED":
      return { text: "1Click couldn't complete the swap; it refunds to the stealth wallet.", done: true, failed: true };
  }
}
