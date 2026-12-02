import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import bs58 from "bs58";

export const ONE_CLICK_BASE_URL = "https://1click.chaindefuser.com";
/// The key 1Click signs quotes with, as the SDK pins it.
export const ONE_CLICK_MANAGER_PUBKEY = "ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc";

/// ZEC on Zcash, as 1Click names it: deposits are made on Zcash itself.
export const ONE_CLICK_ZEC_ON_ZCASH = "nep141:zec.omft.near";
/// ZEC on Solana — the mint the pool's ZEC asset holds (app/src/api/chain.ts).
export const ONE_CLICK_ZEC_ON_SOLANA = "1cs_v1:sol:spl:A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS";

/// How far 1Click may move the price, in bps.
export const ONE_CLICK_SLIPPAGE_BPS = 10;

export const ONE_CLICK_MAX_OVERHEAD = { fixedZat: 100_000n, bps: 50 };

/// The largest `amountIn` acceptable for delivering `amountOut`.
export function maxAmountInFor(amountOut: bigint): bigint {
  return amountOut + ONE_CLICK_MAX_OVERHEAD.fixedZat + (amountOut * BigInt(ONE_CLICK_MAX_OVERHEAD.bps)) / 10_000n;
}

export interface OneClickQuoteRequest {
  dry: boolean;
  swapType: "EXACT_INPUT" | "EXACT_OUTPUT" | "FLEX_INPUT" | "ANY_INPUT";
  slippageTolerance: number;
  originAsset: string;
  depositType: "ORIGIN_CHAIN" | "INTENTS" | "CONFIDENTIAL_INTENTS";
  destinationAsset: string;
  amount: string;
  refundTo: string;
  refundType: "ORIGIN_CHAIN" | "INTENTS" | "CONFIDENTIAL_INTENTS";
  recipient: string;
  recipientType: "DESTINATION_CHAIN" | "INTENTS" | "CONFIDENTIAL_INTENTS";
  deadline: string;
  quoteWaitingTimeMs?: number;
  referral?: string;
  appFees?: { recipient: string; fee: number }[];
  [extra: string]: unknown;
}

export interface OneClickQuote {
  amountIn: string;
  amountInFormatted: string;
  amountInUsd: string;
  minAmountIn: string;
  amountOut: string;
  amountOutFormatted: string;
  amountOutUsd: string;
  minAmountOut: string;
  depositAddress?: string;
  depositMemo?: string;
  deadline?: string;
  timeWhenInactive?: string;
  timeEstimate?: number;
  refundFee?: string;
  withdrawFee?: string;
}

export interface OneClickQuoteResponse {
  quote: OneClickQuote;
  quoteRequest: OneClickQuoteRequest;
  signature: string;
  timestamp: string;
  correlationId?: string;
}

/// What 1Click reports about a deposit address.
export type OneClickStatus =
  | "PENDING_DEPOSIT"
  | "KNOWN_DEPOSIT_TX"
  | "PROCESSING"
  | "SUCCESS"
  | "INCOMPLETE_DEPOSIT"
  | "REFUNDED"
  | "FAILED";

export function zecInQuoteRequest(options: {
  amountOut: bigint;
  recipient: string;
  refundTo: string;
  deadline: Date;
  appFees?: { recipient: string; fee: number }[];
}): OneClickQuoteRequest {
  return {
    dry: false,
    swapType: "EXACT_OUTPUT",
    slippageTolerance: ONE_CLICK_SLIPPAGE_BPS,
    originAsset: ONE_CLICK_ZEC_ON_ZCASH,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: ONE_CLICK_ZEC_ON_SOLANA,
    amount: options.amountOut.toString(),
    refundTo: options.refundTo,
    refundType: "ORIGIN_CHAIN",
    recipient: options.recipient,
    recipientType: "DESTINATION_CHAIN",
    // 1Click's own format: seconds, no fraction.
    deadline: options.deadline.toISOString().replace(/\.\d{3}Z$/, "Z"),
    quoteWaitingTimeMs: 3_000,
    ...(options.appFees && options.appFees.length > 0 ? { appFees: options.appFees } : {}),
  };
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

function signedFields(response: OneClickQuoteResponse): Record<string, unknown> {
  const request = response.quoteRequest;
  const quote = response.quote;
  const signedRequest = {
    dry: request.dry,
    swapType: request.swapType,
    slippageTolerance: request.slippageTolerance,
    originAsset: request.originAsset,
    depositType: request.depositType,
    destinationAsset: request.destinationAsset,
    amount: request.amount,
    refundTo: request.refundTo,
    refundType: request.refundType,
    recipient: request.recipient,
    recipientType: request.recipientType,
    deadline: request.deadline,
    quoteWaitingTimeMs: request.quoteWaitingTimeMs || undefined,
    referral: request.referral || undefined,
    virtualChainRecipient: (request.virtualChainRecipient as string) || undefined,
    virtualChainRefundRecipient: (request.virtualChainRefundRecipient as string) || undefined,
    customRecipientMsg: (request.customRecipientMsg as string) || undefined,
  };
  const amounts = {
    amountIn: quote.amountIn,
    amountInFormatted: quote.amountInFormatted,
    amountInUsd: quote.amountInUsd,
    minAmountIn: quote.minAmountIn,
    amountOut: quote.amountOut,
    amountOutFormatted: quote.amountOutFormatted,
    amountOutUsd: quote.amountOutUsd,
    minAmountOut: quote.minAmountOut,
  };
  const signedQuote = request.dry
    ? amounts
    : {
        ...amounts,
        depositAddress: quote.depositAddress || undefined,
        depositMemo: quote.depositMemo || undefined,
        deadline: quote.deadline || undefined,
        timeWhenInactive: quote.timeWhenInactive || undefined,
        timeEstimate: quote.timeEstimate || undefined,
        refundFee: quote.refundFee || undefined,
        withdrawFee: quote.withdrawFee || undefined,
      };
  return { ...signedRequest, ...signedQuote, timestamp: response.timestamp };
}

const unprefixed = (value: string) => (value.startsWith("ed25519:") ? value.slice("ed25519:".length) : value);

/// What 1Click signs: base58 of the sha256 of the signed fields' stable JSON, as UTF-8 bytes.
export function oneClickSignedMessage(response: Omit<OneClickQuoteResponse, "signature">): Uint8Array {
  const fields = signedFields({ ...response, signature: "" });
  return new TextEncoder().encode(bs58.encode(Buffer.from(sha256(new TextEncoder().encode(stableStringify(fields))))));
}

/// Whether 1Click signed this quote.
export function verifyOneClickSignature(response: OneClickQuoteResponse, managerPubkey = ONE_CLICK_MANAGER_PUBKEY): boolean {
  try {
    return ed25519.verify(
      bs58.decode(unprefixed(response.signature)),
      oneClickSignedMessage(response),
      bs58.decode(unprefixed(managerPubkey))
    );
  } catch {
    return false;
  }
}

export function oneClickQuoteProblem(
  response: OneClickQuoteResponse,
  expected: { recipient: string; refundTo: string; amountOut: bigint; maxAmountIn: bigint },
  managerPubkey = ONE_CLICK_MANAGER_PUBKEY
): string | null {
  if (!verifyOneClickSignature(response, managerPubkey)) return "the quote isn't signed by 1Click";
  const request = response.quoteRequest;
  const quote = response.quote;
  if (request.dry) return "the quote is a dry run, with no deposit address";
  if (request.originAsset !== ONE_CLICK_ZEC_ON_ZCASH || request.depositType !== "ORIGIN_CHAIN") {
    return "the quote doesn't take ZEC on Zcash";
  }
  if (request.destinationAsset !== ONE_CLICK_ZEC_ON_SOLANA || request.recipientType !== "DESTINATION_CHAIN") {
    return "the quote doesn't deliver the pool's ZEC on Solana";
  }
  if (request.recipient !== expected.recipient) return "the quote pays someone else";
  if (request.refundTo !== expected.refundTo || request.refundType !== "ORIGIN_CHAIN") {
    return "the quote refunds to an address you didn't give";
  }
  if (request.swapType !== "EXACT_OUTPUT" || BigInt(request.amount) !== expected.amountOut) {
    return "the quote doesn't deliver exactly the amount asked for";
  }
  if (BigInt(quote.amountOut) !== expected.amountOut) return "the quote doesn't deliver exactly the amount asked for";
  if (!quote.depositAddress) return "the quote has no deposit address";
  if (BigInt(quote.amountIn) > expected.maxAmountIn) {
    return `the quote asks for ${quote.amountInFormatted} ZEC to deliver ${quote.amountOutFormatted} — more than fees explain`;
  }
  return null;
}

export const ONE_CLICK_ON_SOLANA: Record<string, { assetId: string; label: "ZEC" | "SOL" | "USDC" }> = {
  A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS: { assetId: ONE_CLICK_ZEC_ON_SOLANA, label: "ZEC" },
  So11111111111111111111111111111111111111112: { assetId: "nep141:sol.omft.near", label: "SOL" },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { assetId: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near", label: "USDC" },
};

export function minAmountOutFor(amountIn: bigint): bigint {
  const overhead = ONE_CLICK_MAX_OVERHEAD.fixedZat + (amountIn * BigInt(ONE_CLICK_MAX_OVERHEAD.bps)) / 10_000n;
  return amountIn > overhead ? amountIn - overhead : 0n;
}

export const ONE_CLICK_SWAP_MAX_LOSS = { bps: 100, fixedZat: ONE_CLICK_MAX_OVERHEAD.fixedZat };

export function zecOutQuoteRequest(options: {
  originAsset?: string;
  amountIn: bigint;
  recipient: string;
  refundTo: string;
  deadline: Date;
}): OneClickQuoteRequest {
  return {
    dry: false,
    swapType: "EXACT_INPUT",
    slippageTolerance: ONE_CLICK_SLIPPAGE_BPS,
    originAsset: options.originAsset ?? ONE_CLICK_ZEC_ON_SOLANA,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: ONE_CLICK_ZEC_ON_ZCASH,
    amount: options.amountIn.toString(),
    refundTo: options.refundTo,
    refundType: "ORIGIN_CHAIN",
    recipient: options.recipient,
    recipientType: "DESTINATION_CHAIN",
    deadline: options.deadline.toISOString().replace(/\.\d{3}Z$/, "Z"),
    quoteWaitingTimeMs: 3_000,
  };
}

export function oneClickExitQuoteProblem(
  response: OneClickQuoteResponse,
  expected: { originAsset?: string; recipient: string; refundTo: string; amountIn: bigint },
  managerPubkey = ONE_CLICK_MANAGER_PUBKEY
): string | null {
  if (!verifyOneClickSignature(response, managerPubkey)) return "the quote isn't signed by 1Click";
  const request = response.quoteRequest;
  const quote = response.quote;
  const originAsset = expected.originAsset ?? ONE_CLICK_ZEC_ON_SOLANA;
  if (request.dry) return "the quote is a dry run, with no deposit address";
  if (request.originAsset !== originAsset || request.depositType !== "ORIGIN_CHAIN") {
    return "the quote doesn't take the token you're sending";
  }
  if (request.destinationAsset !== ONE_CLICK_ZEC_ON_ZCASH || request.recipientType !== "DESTINATION_CHAIN") {
    return "the quote doesn't pay ZEC on Zcash";
  }
  if (request.recipient !== expected.recipient) return "the quote pays someone else";
  if (request.refundTo !== expected.refundTo || request.refundType !== "ORIGIN_CHAIN") {
    return "the quote refunds to an address you didn't give";
  }
  if (request.swapType !== "EXACT_INPUT" || BigInt(request.amount) !== expected.amountIn || BigInt(quote.amountIn) !== expected.amountIn) {
    return "the quote doesn't take exactly the amount asked for";
  }
  if (!quote.depositAddress) return "the quote has no deposit address";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(quote.depositAddress)) return "the quote's deposit address isn't a Solana address";
  const tooLittle = `the quote delivers as little as ${quote.amountOutFormatted} ZEC for ${quote.amountInFormatted} — more than fees explain`;
  if (originAsset === ONE_CLICK_ZEC_ON_SOLANA) {
    return BigInt(quote.minAmountOut) < minAmountOutFor(expected.amountIn) ? tooLittle : null;
  }
  const usdIn = Number(quote.amountInUsd);
  const usdOut = Number(quote.amountOutUsd);
  const amountOut = Number(quote.amountOut);
  const minOut = Number(quote.minAmountOut);
  if (!(usdIn > 0 && usdOut > 0 && amountOut > 0 && minOut > 0)) return "the quote doesn't price what it swaps";
  const usdPerZat = usdOut / amountOut;
  const allowedLoss = (usdIn * ONE_CLICK_SWAP_MAX_LOSS.bps) / 10_000 + Number(ONE_CLICK_SWAP_MAX_LOSS.fixedZat) * usdPerZat;
  return minOut * usdPerZat < usdIn - allowedLoss ? tooLittle : null;
}
