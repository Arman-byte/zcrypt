// Does the real 1Click do what the pool's NEAR route assumes?

import * as fs from "fs";
import * as path from "path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import {
  ONE_CLICK_BASE_URL,
  ONE_CLICK_ZEC_ON_SOLANA,
  OneClickQuoteResponse,
  OneClickStatus,
  maxAmountInFor,
  oneClickExitQuoteProblem,
  oneClickQuoteProblem,
  zecInQuoteRequest,
  zecOutQuoteRequest,
} from "./one_click";
import { exitLamportsNeeded, nearExitTransaction } from "../app/src/pool/near_exit";
import { paymentRequestUri, zecDecimal } from "../app/src/pool/zip321";

const STATE_DIR = path.join(__dirname, "..", ".near-check");
const WALLET_FILE = path.join(STATE_DIR, "wallet.json");
const LOG_FILE = path.join(STATE_DIR, "log.jsonl");

const ZEC_MINT = new PublicKey("A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS");
const ZEC_DECIMALS = 8;
const RPC = process.env.SOLANA_RPC ?? "https://api.mainnet-beta.solana.com";

const DEADLINE_MS = 60 * 60 * 1000;
const POLL_MS = 15_000;
const POLL_LIMIT_MS = 3 * 60 * 60 * 1000;
const FINAL: OneClickStatus[] = ["SUCCESS", "REFUNDED", "FAILED"];

/// The largest amount this script will quote: it is a check, not a bridge.
const MAX_ZAT = 5_000_000n;

function log(kind: string, data: unknown): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), kind, data }) + "\n");
}

function loadWallet(): Keypair {
  if (fs.existsSync(WALLET_FILE)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const wallet = Keypair.generate();
  fs.writeFileSync(WALLET_FILE, JSON.stringify(Array.from(wallet.secretKey)), { mode: 0o600 });
  console.log(`New throwaway wallet ${wallet.publicKey.toBase58()} (key in ${WALLET_FILE})`);
  return wallet;
}

async function oneClick(method: "GET" | "POST", route: string, body?: unknown): Promise<unknown> {
  const apiKey = process.env.ONE_CLICK_API_KEY;
  const response = await fetch(`${ONE_CLICK_BASE_URL}${route}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const parsed = await response.json().catch(() => ({}));
  log(`${method} ${route.split("?")[0]}`, { request: body, httpStatus: response.status, response: parsed });
  if (!response.ok) throw new Error(`1Click ${response.status}: ${(parsed as { message?: string }).message ?? response.statusText}`);
  return parsed;
}

function zat(text: string | undefined, what: string): bigint {
  if (text === undefined) return 1_000_000n;
  if (!/^\d+(\.\d{1,8})?$/.test(text)) throw new Error(`${what} is a ZEC amount, like 0.01`);
  const [whole, fraction = ""] = text.split(".");
  const amount = BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
  if (amount <= 0n || amount > MAX_ZAT) throw new Error(`${what} must be above 0 and at most ${zecDecimal(MAX_ZAT)} ZEC`);
  return amount;
}

function unifiedAddress(address: string | undefined): string {
  // Mainnet unified only: testnet ones get as far as 1Click, which refuses them.
  if (!address || !/^u1[0-9a-z]{60,500}$/.test(address)) throw new Error("give a mainnet unified address of yours (u1…) with an Orchard receiver");
  return address;
}

async function zecHeld(connection: Connection, owner: PublicKey): Promise<bigint> {
  const account = getAssociatedTokenAddressSync(ZEC_MINT, owner, true);
  const info = await connection.getAccountInfo(account);
  return info ? unpackAccount(account, info).amount : 0n;
}

/// Polls 1Click until the swap is final, printing each change.
async function follow(depositAddress: string): Promise<OneClickStatus> {
  const started = Date.now();
  let last: string | undefined;
  for (;;) {
    const response = (await oneClick("GET", `/v0/status?depositAddress=${encodeURIComponent(depositAddress)}`)) as { status?: OneClickStatus; swapDetails?: unknown };
    const status = response.status ?? "?";
    if (status !== last) {
      console.log(`${new Date().toISOString().slice(11, 19)}  ${status}`);
      if (response.swapDetails) console.log(JSON.stringify(response.swapDetails, null, 2));
      last = status;
    }
    if (FINAL.includes(status as OneClickStatus)) return status as OneClickStatus;
    if (Date.now() - started > POLL_LIMIT_MS) {
      console.log(`Still ${status} after ${POLL_LIMIT_MS / 3_600_000} h — resume with: status ${depositAddress}`);
      return status as OneClickStatus;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function inbound(refundTo: string, amountOut: bigint, sendHalf: boolean): Promise<void> {
  const wallet = loadWallet();
  const request = zecInQuoteRequest({
    amountOut,
    recipient: wallet.publicKey.toBase58(),
    refundTo,
    deadline: new Date(Date.now() + DEADLINE_MS),
  });
  const response = (await oneClick("POST", "/v0/quote", request)) as OneClickQuoteResponse;
  const problem = oneClickQuoteProblem(response, {
    recipient: wallet.publicKey.toBase58(),
    refundTo,
    amountOut,
    maxAmountIn: maxAmountInFor(amountOut),
  });
  if (problem) throw new Error(`the app would refuse this quote: ${problem}`);
  const quote = response.quote;
  const send = sendHalf ? BigInt(quote.amountIn) / 2n : BigInt(quote.amountIn);
  console.log(`Signed quote checks out (the app's own checks).
  delivers   ${quote.amountOutFormatted} ZEC to ${wallet.publicKey.toBase58()} on Solana
  asks for   ${quote.amountInFormatted} ZEC (min ${zecDecimal(BigInt(quote.minAmountIn))}), withdraw fee ${quote.withdrawFee ?? "?"}, refund fee ${quote.refundFee ?? "?"}
  deadline   ${quote.deadline} (asked ${request.deadline}), inactive after ${quote.timeWhenInactive ?? "?"}, ~${quote.timeEstimate ?? "?"} s

Send EXACTLY ${zecDecimal(send)} ZEC${sendHalf ? " (half — this is the refund test)" : ""} from your Zcash wallet to
  ${quote.depositAddress}
  ${paymentRequestUri({ address: quote.depositAddress!, amountZat: send })}
`);
  const before = await zecHeld(new Connection(RPC, "confirmed"), wallet.publicKey);
  const status = await follow(quote.depositAddress!);
  const after = await zecHeld(new Connection(RPC, "confirmed"), wallet.publicKey);
  console.log(`Wallet ZEC on Solana: ${zecDecimal(before)} → ${zecDecimal(after)} (${status})`);
  if (sendHalf) console.log("Check your Zcash wallet for the refund: which pool it landed in, how much, and how long it took.");
}

async function outbound(recipient: string): Promise<void> {
  const wallet = loadWallet();
  const connection = new Connection(RPC, "confirmed");
  const amountIn = await zecHeld(connection, wallet.publicKey);
  if (amountIn === 0n) throw new Error("the wallet holds no ZEC on Solana — run `in` first");
  const lamports = BigInt(await connection.getBalance(wallet.publicKey));
  if (lamports < exitLamportsNeeded(ZEC_MINT) + 5_000n) {
    throw new Error(`the wallet needs ~0.01 SOL for the exit (has ${Number(lamports) / 1e9}); send some to ${wallet.publicKey.toBase58()}`);
  }
  const refundTo = wallet.publicKey.toBase58();
  const request = zecOutQuoteRequest({ amountIn, recipient, refundTo, deadline: new Date(Date.now() + DEADLINE_MS) });
  const response = (await oneClick("POST", "/v0/quote", request)) as OneClickQuoteResponse;
  const problem = oneClickExitQuoteProblem(response, { originAsset: ONE_CLICK_ZEC_ON_SOLANA, recipient, refundTo, amountIn });
  if (problem) throw new Error(`the app would refuse this quote: ${problem}`);
  const quote = response.quote;
  console.log(`Signed quote checks out: ${quote.amountInFormatted} ZEC in → at least ${zecDecimal(BigInt(quote.minAmountOut))} ZEC to your u1 (quoted ${quote.amountOutFormatted}), ~${quote.timeEstimate ?? "?"} s`);

  // The app's own exit transaction (pool/near_exit.ts), signed by a plain key.
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const transaction = nearExitTransaction({
    mint: ZEC_MINT,
    decimals: ZEC_DECIMALS,
    wallet: wallet.publicKey,
    depositAddress: new PublicKey(quote.depositAddress!),
    amount: amountIn,
    blockhash,
    lastValidBlockHeight,
  });
  const signature = await sendAndConfirmTransaction(connection, transaction, [wallet], { commitment: "confirmed" });
  log("exit tx", { signature, depositAddress: quote.depositAddress });
  console.log(`Sent: https://solscan.io/tx/${signature}`);
  const status = await follow(quote.depositAddress!);
  console.log(`${status}. Check your Zcash wallet: the amount, that it arrived shielded (Orchard), and when.`);
}

async function showWallet(): Promise<void> {
  const wallet = loadWallet();
  const connection = new Connection(RPC, "confirmed");
  const lamports = await connection.getBalance(wallet.publicKey);
  console.log(`${wallet.publicKey.toBase58()}\n  SOL ${lamports / 1e9}\n  ZEC ${zecDecimal(await zecHeld(connection, wallet.publicKey))}`);
}

async function sweep(to: string | undefined): Promise<void> {
  if (!to) throw new Error("give a Solana address of yours");
  const wallet = loadWallet();
  const connection = new Connection(RPC, "confirmed");
  if ((await zecHeld(connection, wallet.publicKey)) > 0n) throw new Error("the wallet still holds ZEC — run `out` first");
  const fee = 5_000;
  const lamports = (await connection.getBalance(wallet.publicKey)) - fee;
  if (lamports <= 0) throw new Error("nothing to sweep");
  const transaction = new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: new PublicKey(to), lamports }));
  const signature = await sendAndConfirmTransaction(connection, transaction, [wallet], { commitment: "confirmed" });
  console.log(`Swept ${lamports / 1e9} SOL: https://solscan.io/tx/${signature}`);
}

async function main(): Promise<void> {
  const [command, first, second] = process.argv.slice(2);
  switch (command) {
    case "wallet":
      return showWallet();
    case "in":
      return inbound(unifiedAddress(first), zat(second, "the amount"), false);
    case "short":
      return inbound(unifiedAddress(first), zat(second, "the amount"), true);
    case "out":
      return outbound(unifiedAddress(first));
    case "status":
      if (!first) throw new Error("give the deposit address");
      await follow(first);
      return;
    case "sweep":
      return sweep(first);
    default:
      console.log("commands: wallet | in <u1> [ZEC] | short <u1> [ZEC] | out <u1> | status <deposit address> | sweep <solana address>");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
