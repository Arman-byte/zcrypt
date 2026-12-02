// Client for the anonymous relayer (federation/relayer_server.ts).

import { POW_HEADER, PowPolicy, solvePow } from "@repo/federation/request_pow";
import type { JoinSplitRequestBody } from "@repo/scripts/join_split_request";
import type { VaultOpRequestBody } from "@repo/scripts/vault_op_request";
import type { NearRouteInfo } from "@repo/federation/near_route";
import type { OneClickQuoteResponse, OneClickStatus } from "@repo/scripts/one_click";

export interface RelayerInfo {
  programId: string;
  relayer: string;
  pow: PowPolicy | null;
  submission: { assets: number[]; opsPerWindow: number; windowMs: number } | null;
  /// What the relayer charges per asset, in the asset token's base units.
  fees: { assetId: number; minFeeBaseUnits: string }[];
  federation: FederationStatus | null;
  near?: NearRouteInfo | null;
}

export type { NearRouteInfo };

/// Whether the federation says it runs without Zcash.
export const zcashBridgeOff = (status: FederationStatus | null | undefined): boolean => status?.zcashBridge === false;

export interface FederationStatus {
  version: number;
  updatedAt: number;
  zcashBridge?: boolean;
  zcashDepositAddress: string;
  entry: { feeBps: number };
  exit: { feeBps: number };
  minConfirmations: number;
  /// Seconds per block those confirmations are counted in; older federations leave it out, meaning 75.
  blockSeconds?: number;
  /// Named as federation/public_status.ts publishes them.
  stock?: { solanaZat?: string; zcashAtLeastZat?: string };
  /// The liquidity pools this bridge swaps and rebalances through, as the federation last read them.
  markets?: MarketSnapshot[];
}

export interface MarketSide {
  symbol: string;
  mint: string;
  decimals: number;
}

export interface MarketSnapshot {
  venue: string;
  address: string;
  base: MarketSide;
  quote: MarketSide;
  /// Quote per unit of base, decimal.
  price: string;
  feeBps: number;
  /// Base units, or null when the venue doesn't cheaply say.
  baseReserve: string | null;
  quoteReserve: string | null;
}

export class RelayerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type JoinSplitRequest = JoinSplitRequestBody;

export type VaultOpRequest = VaultOpRequestBody;

/// How often a ticketed submission is asked after, and when to stop asking.
const TICKET_POLL_MS = 3_000;
const TICKET_GIVE_UP_MS = 15 * 60_000;
const transient = (status: number) => status === 0 || status === 429 || (status >= 502 && status <= 504) || (status >= 520 && status <= 530);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RelayerClient {
  private pow: PowPolicy | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  async info(): Promise<RelayerInfo> {
    const info = (await this.get("/v1/info")) as RelayerInfo;
    this.pow = info.pow;
    return info;
  }

  joinSplit(request: JoinSplitRequest): Promise<{ signature: string }> {
    return this.submit("/v1/join-split", request);
  }

  /// A vault allocation or redemption.
  vaultOp(request: VaultOpRequest): Promise<{ signature: string }> {
    return this.submit("/v1/vault-op", request);
  }

  /// A submission, then its answer.
  private async submit(path: string, request: unknown): Promise<{ signature: string }> {
    const answer = await this.post(`${path}?ticket=1`, request);
    if (typeof answer?.signature === "string") return { signature: answer.signature };
    if (typeof answer?.ticket !== "string") throw new RelayerError(502, "the relayer answered without a signature or a ticket");

    const deadline = Date.now() + TICKET_GIVE_UP_MS;
    let lastProblem = "";
    while (Date.now() < deadline) {
      await sleep(TICKET_POLL_MS);
      let result: any;
      try {
        result = await this.collect(answer.ticket);
      } catch (err) {
        if (!(err instanceof RelayerError) || !transient(err.status)) {
          if (err instanceof RelayerError && err.status === 404) {
            throw new RelayerError(
              404,
              "the relayer no longer knows this operation's ticket (it may have restarted). The operation may or may " +
                "not have been sent — check your balance before trying again."
            );
          }
          // Anything else the relayer answered is its verdict on the operation.
          throw err;
        }
        lastProblem = err instanceof Error ? err.message : String(err);
        continue;
      }
      if (typeof result?.signature === "string") return { signature: result.signature };
    }
    throw new RelayerError(
      0,
      `the relayer has your operation queued but hasn't confirmed it was sent after ${TICKET_GIVE_UP_MS / 60_000} minutes` +
        `${lastProblem ? ` (last problem: ${lastProblem})` : ""}. It may still land — check your balance before trying again.`
    );
  }

  private async collect(ticket: string): Promise<any> {
    const body = JSON.stringify({ ticket });
    const url = `${this.baseUrl}/v1/result`;
    const response = await reachable("relayer", url, (status, message) => new RelayerError(status, message), () =>
      this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      })
    );
    return this.body(response);
  }

  /// A 1Click quote paying a note of `sizeZat` (plus the shield fee) to the stealth wallet `recipient`.
  nearQuote(request: { sizeZat: string; recipient: string; refundTo: string }): Promise<OneClickQuoteResponse> {
    return this.post("/v1/near/quote", request);
  }

  /// Where the swap paying into this deposit address has got to.
  nearStatus(depositAddress: string): Promise<{ status: OneClickStatus }> {
    return this.post("/v1/near/status", { depositAddress });
  }

  /// A shield the stealth wallet signed, for the relayer to co-sign as payer and send.
  nearShield(transaction: string, lastValidBlockHeight: number): Promise<{ signature: string }> {
    return this.post("/v1/near/shield", { transaction, lastValidBlockHeight });
  }

  nearExitQuote(request: { mint: string; amount: string; recipient: string; refundTo: string }): Promise<OneClickQuoteResponse> {
    return this.post("/v1/near/exit-quote", request);
  }

  private async get(path: string): Promise<unknown> {
    return this.body(
      await reachable("relayer", `${this.baseUrl}${path}`, (status, message) => new RelayerError(status, message), () =>
        this.fetchImpl(`${this.baseUrl}${path}`, { credentials: "omit", referrerPolicy: "no-referrer" })
      )
    );
  }

  private async post(path: string, request: unknown, retry = true): Promise<any> {
    const body = JSON.stringify(request);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.pow && this.pow.difficultyBits > 0) headers[POW_HEADER] = solvePow(body, this.pow);

    const response = await reachable("relayer", `${this.baseUrl}${path}`, (status, message) => new RelayerError(status, message), () =>
      this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers,
        body,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      })
    );
    if (response.status === 400 && retry) {
      const problem = await response.clone().json().catch(() => ({}));
      if (typeof problem?.error === "string" && problem.error.includes("proof of work")) {
        await this.info();
        return this.post(path, request, false);
      }
    }
    return this.body(response);
  }

  private async body(response: Response): Promise<any> {
    const text = await response.text();
    let parsed: any;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new RelayerError(response.status, `the relayer answered with something that isn't JSON (HTTP ${response.status})`);
    }
    if (!response.ok) throw new RelayerError(response.status, parsed?.error ?? unreachable(response.status, "relayer"));
    return parsed;
  }
}

/// Runs a request and turns "the network refused" into words.
export async function reachable(
  service: "relayer" | "indexer",
  url: string,
  /// The caller's own error type, so each client keeps the one its callers already catch on.
  fail: (status: number, message: string) => Error,
  run: () => Promise<Response>
): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof Error && err.name === "ObliviousHttpError") throw fail(0, err.message);
    const detail = err instanceof Error ? err.message : String(err);
    throw fail(0, `can't reach the ${service} at ${url} — is it running? (${detail})`);
  }
}

/// What to say when a service answers with a status and no explanation of its own.
export function unreachable(status: number, service: "relayer" | "indexer"): string {
  if (status >= 500) {
    return `the ${service} isn't answering (HTTP ${status}) — it may be down, or whatever serves this page can't reach it`;
  }
  if (status === 429) return `the ${service} is refusing requests for now (HTTP 429); try again shortly`;
  return `the ${service} refused the request (HTTP ${status})`;
}
