// The testnet demo's faucet, for testers who arrive with no wallets at all.

import { SANCTIONED_MESSAGE, isSanctionedSolana } from "../federation/sanctions";
import * as http from "http";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { FakeOneClick, FakeOneClickError } from "./fake_one_click";

const DAY_MS = 24 * 60 * 60 * 1000;
const SEND_FEE_MARGIN_ZAT = 50_000n;
const WALLET_EMPTY =
  "The demo's Zcash wallet is out of test ZEC right now, so it can't send this one. Try again later, or send it from a testnet Zcash wallet of your own.";

export interface DemoFaucetLimits {
  /// The largest deposit the faucet sends: a 0.1 ZEC note's quote, with room.
  maxSendZat: bigint;
  /// What it sends in all, per day.
  dailyBudgetZat: bigint;
  /// Sends of test ZEC per tester per day.
  sendsPerTester: number;
  /// SOL per request, and requests per tester per day.
  solPerRequest: number;
  solRequestsPerTester: number;
  /// USDC per request, in base units, and requests per tester per day.
  usdcPerRequest: bigint;
  usdcRequestsPerTester: number;
}

/// Pays test USDC from the demo's float: `units` to `to`'s token account, made if it doesn't exist.
export type DemoUsdcSender = (to: PublicKey, units: bigint) => Promise<string>;

export const DEFAULT_DEMO_FAUCET_LIMITS: DemoFaucetLimits = {
  maxSendZat: 12_000_000n,
  dailyBudgetZat: 100_000_000n,
  sendsPerTester: 3,
  solPerRequest: 2,
  solRequestsPerTester: 3,
  // One shield at the middle common size.
  usdcPerRequest: 100_000_000n,
  usdcRequestsPerTester: 3,
};

export class DemoFaucet {
  /// When each tester was last served, by kind; and what was sent when.
  private readonly served = new Map<string, number[]>();
  private readonly spent: { at: number; zat: bigint }[] = [];

  constructor(
    private readonly options: {
      oneClick: FakeOneClick;
      connection: Connection;
      zcashAddress: string | null;
      /// Null when the playground keeps no USDC float.
      usdc?: DemoUsdcSender | null;
      limits?: DemoFaucetLimits;
      log?: (message: string) => void;
    }
  ) {}

  log(message: string): void {
    this.options.log?.(message);
  }

  private get limits(): DemoFaucetLimits {
    return this.options.limits ?? DEFAULT_DEMO_FAUCET_LIMITS;
  }

  async info(tester: string) {
    const limits = this.limits;
    const spendable = await this.options.oneClick.payerSpendableZat().catch(() => null);
    return {
      zcashAddress: this.options.zcashAddress,
      canSendZat: spendable === null ? null : (spendable > SEND_FEE_MARGIN_ZAT ? spendable - SEND_FEE_MARGIN_ZAT : 0n).toString(),
      maxSendZat: limits.maxSendZat.toString(),
      sendsLeft: Math.max(0, limits.sendsPerTester - this.recent(`zec:${tester}`).length),
      budgetLeftZat: this.budgetLeft().toString(),
      solPerRequest: limits.solPerRequest,
      solRequestsLeft: Math.max(0, limits.solRequestsPerTester - this.recent(`sol:${tester}`).length),
      /// Null when this faucet has no USDC to give.
      usdcPerRequest: this.options.usdc ? limits.usdcPerRequest.toString() : null,
      usdcRequestsLeft: Math.max(0, limits.usdcRequestsPerTester - this.recent(`usdc:${tester}`).length),
    };
  }

  /// Pays a deposit the stand-in quoted: all of it, or half with `short`, to see a short send refunded.
  async sendTestZec(tester: string, depositAddress: string, short: boolean): Promise<{ status: string }> {
    const limits = this.limits;
    const amountIn = this.options.oneClick.payable(depositAddress);
    if (amountIn === null) throw new FakeOneClickError(409, "that isn't a deposit address waiting for ZEC");
    if (amountIn > limits.maxSendZat) throw new FakeOneClickError(400, "the demo only sends ZEC for the smallest note size");
    const amount = short ? amountIn / 2n : amountIn;
    if (amount > this.budgetLeft()) throw new FakeOneClickError(429, "the demo has sent all the test ZEC it can today — try again tomorrow");
    const spendable = await this.options.oneClick.payerSpendableZat();
    if (spendable !== null && spendable < amount + SEND_FEE_MARGIN_ZAT) {
      this.log(`demo faucet: the demo Zcash wallet holds ${spendable} zat, too little for a ${amount} zat send — top it up`);
      throw new FakeOneClickError(503, WALLET_EMPTY);
    }
    this.take(`zec:${tester}`, limits.sendsPerTester, "test ZEC sends");
    const entry = { at: Date.now(), zat: amount };
    this.spent.push(entry);
    try {
      const result = await this.options.oneClick.pay(depositAddress, short ? amount : undefined);
      this.log(`demo faucet: sent ${short ? "half of " : ""}a deposit's test ZEC for a tester`);
      return result;
    } catch (err) {
      // Refused before anything went out: the tester and the budget get it back.
      const empty = err instanceof Error && /Insufficient balance/.test(err.message);
      if (err instanceof FakeOneClickError || empty) {
        this.spent.splice(this.spent.indexOf(entry), 1);
        this.served.get(`zec:${tester}`)?.pop();
      }
      if (empty) {
        this.log(`demo faucet: the demo Zcash wallet couldn't pay a send — top it up (${err.message})`);
        throw new FakeOneClickError(503, WALLET_EMPTY);
      }
      throw err;
    }
  }

  /// Test SOL for a demo wallet, from the validator's airdrop.
  async sendSol(tester: string, address: string): Promise<{ signature: string }> {
    let to: PublicKey;
    try {
      to = new PublicKey(address);
    } catch {
      throw new FakeOneClickError(400, "address is not a Solana address");
    }
    if (isSanctionedSolana(to.toBase58())) throw new FakeOneClickError(451, SANCTIONED_MESSAGE);
    const limits = this.limits;
    this.take(`sol:${tester}`, limits.solRequestsPerTester, "test SOL requests");
    const { connection } = this.options;
    try {
      const signature = await connection.requestAirdrop(to, limits.solPerRequest * LAMPORTS_PER_SOL);
      await connection.confirmTransaction(signature, "confirmed");
      return { signature };
    } catch (err) {
      this.served.get(`sol:${tester}`)?.pop();
      throw err;
    }
  }

  /// Test USDC for a demo wallet, from the playground's float.
  async sendUsdc(tester: string, address: string): Promise<{ signature: string }> {
    const send = this.options.usdc;
    if (!send) throw new FakeOneClickError(404, "this demo has no test USDC");
    let to: PublicKey;
    try {
      to = new PublicKey(address);
    } catch {
      throw new FakeOneClickError(400, "address is not a Solana address");
    }
    if (isSanctionedSolana(to.toBase58())) throw new FakeOneClickError(451, SANCTIONED_MESSAGE);
    const limits = this.limits;
    this.take(`usdc:${tester}`, limits.usdcRequestsPerTester, "test USDC requests");
    try {
      return { signature: await send(to, limits.usdcPerRequest) };
    } catch (err) {
      this.served.get(`usdc:${tester}`)?.pop();
      throw err;
    }
  }

  /// Counts one more for `key` today, or throws 429 if that's past `limit`.
  private take(key: string, limit: number, what: string): void {
    const times = this.recent(key);
    if (times.length >= limit) throw new FakeOneClickError(429, `that's all the ${what} the demo gives one person a day`);
    times.push(Date.now());
    this.served.set(key, times);
  }

  /// `key`'s times within the last day; older ones are forgotten.
  private recent(key: string): number[] {
    const cutoff = Date.now() - DAY_MS;
    const times = (this.served.get(key) ?? []).filter((at) => at > cutoff);
    if (times.length === 0) this.served.delete(key);
    else this.served.set(key, times);
    return times;
  }

  private budgetLeft(): bigint {
    const cutoff = Date.now() - DAY_MS;
    while (this.spent.length > 0 && this.spent[0].at <= cutoff) this.spent.shift();
    const used = this.spent.reduce((sum, entry) => sum + entry.zat, 0n);
    return used >= this.limits.dailyBudgetZat ? 0n : this.limits.dailyBudgetZat - used;
  }
}

/// The faucet's routes.
export function createDemoFaucetServer(faucet: DemoFaucet, { trustProxy = false }: { trustProxy?: boolean } = {}): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const forwarded = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim() : "";
    const tester = forwarded || req.socket.remoteAddress || "unknown";
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 4096) req.destroy();
    });
    req.on("end", async () => {
      try {
        if (req.method === "GET" && url.pathname === "/demo/info") return answer(200, await faucet.info(tester));
        const body = req.method === "POST" && raw ? JSON.parse(raw) : {};
        if (req.method === "POST" && url.pathname === "/demo/send-test-zec") {
          return answer(200, await faucet.sendTestZec(tester, String(body.depositAddress ?? ""), body.short === true));
        }
        if (req.method === "POST" && url.pathname === "/demo/sol") return answer(200, await faucet.sendSol(tester, String(body.address ?? "")));
        if (req.method === "POST" && url.pathname === "/demo/usdc") return answer(200, await faucet.sendUsdc(tester, String(body.address ?? "")));
        answer(404, { message: "not found" });
      } catch (err) {
        if (err instanceof FakeOneClickError) return answer(err.status, { message: err.message });
        faucet.log(`demo faucet: ${url.pathname} failed: ${err instanceof Error ? err.message : String(err)}`);
        answer(502, { message: "the demo couldn't do that just now — try again in a minute" });
      }
    });
  });
}
