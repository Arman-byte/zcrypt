// HTTP front for the Relayer.

import * as http from "http";
import { randomBytes } from "crypto";
import { Relayer, RelayerError } from "./relayer";
import type { NearRoute } from "./near_route";
import { POW_HEADER, PowPolicy, powProblem } from "./request_pow";

const MAX_BODY_BYTES = 64 * 1024;
const POST_ROUTES = ["/v1/join-split", "/v1/vault-op"];
/// Where a client collects a submission it was given a ticket for.
const RESULT_ROUTE = "/v1/result";
/// How long a ticketed submission is held open before the server answers 202 with its ticket instead.
const DEFAULT_TICKET_HOLD_MS = 20_000;
/// How long a settled ticket's answer is kept for collection.
const TICKET_KEEP_MS = 15 * 60_000;
/// Tickets alive at once.
const MAX_TICKETS = 10_000;
const NEAR_ROUTES = ["/v1/near/quote", "/v1/near/status", "/v1/near/shield", "/v1/near/exit-quote"];

export type AnonymousRelayerApi = Pick<Relayer, "info" | "joinSplit" | "vaultOp">;

function readBody(request: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RelayerError(413, "request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function parseJson(raw: Buffer): any {
  try {
    return raw.length ? JSON.parse(raw.toString("utf8")) : {};
  } catch {
    throw new RelayerError(400, "invalid JSON");
  }
}

export function createAnonymousRelayerServer(
  relayer: AnonymousRelayerApi,
  options: {
    allowedOrigin?: string;
    log?: (message: string) => void;
    /// Proof-of-work required per POST. Omit (or difficulty 0) to disable.
    pow?: PowPolicy;
    now?: () => number;
    federationStatus?: () => unknown | null;
    /// The NEAR Intents way in.
    near?: Pick<NearRoute, "info" | "quote" | "status" | "shield" | "exitQuote">;
    /// How long a `?ticket=1` submission is held before answering 202.
    ticketHoldMs?: number;
  } = {}
): http.Server {
  const tickets = new Tickets(options.now ?? Date.now);
  const holdMs = options.ticketHoldMs ?? DEFAULT_TICKET_HOLD_MS;
  const pow = options.pow ?? { difficultyBits: 0, bucketSeconds: 60 };
  const cors: Record<string, string> = options.allowedOrigin
    ? {
        "Access-Control-Allow-Origin": options.allowedOrigin,
        // Deliberately no Authorization, and no Allow-Credentials.
        "Access-Control-Allow-Headers": `Content-Type, ${POW_HEADER}`,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      }
    : {};

  return http.createServer(async (request, response) => {
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        ...cors,
      });
      response.end(JSON.stringify(body));
    };

    try {
      if (request.method === "OPTIONS") return reply(204, {});
      if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) {
        return reply(400, { error: "this server is anonymous and refuses credentials and cookies" });
      }
      if (request.method === "GET" && request.url === "/v1/info") {
        return reply(200, {
          ...relayer.info(),
          pow: pow.difficultyBits > 0 ? pow : null,
          ...(options.federationStatus ? { federation: options.federationStatus() ?? null } : {}),
          ...(options.near ? { near: options.near.info() } : {}),
        });
      }
      if (request.method !== "POST") return reply(405, { error: "method not allowed" });
      const [url, query = ""] = (request.url ?? "").split("?", 2);
      if (url === RESULT_ROUTE) {
        const body = parseJson(await readBody(request));
        const found = typeof body?.ticket === "string" ? tickets.get(body.ticket) : undefined;
        if (!found) return reply(404, { error: "unknown or expired ticket" });
        if (found.state === "pending") return reply(200, { pending: true });
        if (found.state === "sent") return reply(200, { signature: found.signature });
        return reply(found.status, { error: found.error });
      }
      const nearRoute = NEAR_ROUTES.includes(url);
      if (!POST_ROUTES.includes(url) && !(nearRoute && options.near)) return reply(404, { error: "not found" });

      const raw = await readBody(request);
      const stamp = request.headers[POW_HEADER];
      const problem = powProblem(typeof stamp === "string" ? stamp : undefined, raw, pow, (options.now ?? Date.now)());
      if (problem) return reply(428, { error: problem, pow });

      const body = parseJson(raw);
      if (nearRoute) {
        const near = options.near!;
        if (url === "/v1/near/quote") return reply(200, await near.quote(body));
        if (url === "/v1/near/status") return reply(200, await near.status(body));
        if (url === "/v1/near/exit-quote") return reply(200, await near.exitQuote(body));
        return reply(200, { signature: await near.shield(body) });
      }
      const submission = url === "/v1/vault-op" ? relayer.vaultOp(body) : relayer.joinSplit(body);
      if (new URLSearchParams(query).get("ticket") !== "1") return reply(200, { signature: await submission });

      const ticket = tickets.track(submission, (err) =>
        options.log?.(`relayer error on ticketed ${url}: ${err instanceof Error ? err.stack : String(err)}`)
      );
      if (!ticket) return reply(503, { error: "the relayer is holding too many unanswered submissions; try again shortly" });
      const settled = await Promise.race([
        submission.then(
          () => true,
          () => true
        ),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), holdMs).unref()),
      ]);
      if (!settled) return reply(202, { ticket });
      // Settled within the hold: the answer goes back on this request, as it would without a ticket.
      tickets.forget(ticket);
      return reply(200, { signature: await submission });
    } catch (err) {
      if (err instanceof RelayerError) return reply(err.status, { error: err.message });
      options.log?.(`relayer error on ${request.method} ${request.url}: ${err instanceof Error ? err.stack : String(err)}`);
      return reply(500, { error: "internal error" });
    }
  });
}

type TicketState =
  | { state: "pending" }
  | { state: "sent"; signature: string; settledAt: number }
  | { state: "failed"; status: number; error: string; settledAt: number };

class Tickets {
  private readonly entries = new Map<string, TicketState>();

  constructor(private readonly now: () => number) {}

  track(submission: Promise<string>, logUnexpected: (err: unknown) => void): string | null {
    this.prune();
    if (this.entries.size >= MAX_TICKETS) return null;
    const id = randomBytes(16).toString("base64url");
    this.entries.set(id, { state: "pending" });
    submission.then(
      (signature) => this.settle(id, { state: "sent", signature, settledAt: this.now() }),
      (err) => {
        if (err instanceof RelayerError) {
          this.settle(id, { state: "failed", status: err.status, error: err.message, settledAt: this.now() });
        } else {
          logUnexpected(err);
          this.settle(id, { state: "failed", status: 500, error: "internal error", settledAt: this.now() });
        }
      }
    );
    return id;
  }

  get(id: string): TicketState | undefined {
    this.prune();
    return this.entries.get(id);
  }

  forget(id: string) {
    this.entries.delete(id);
  }

  private settle(id: string, state: TicketState) {
    if (this.entries.has(id)) this.entries.set(id, state);
  }

  private prune() {
    const cutoff = this.now() - TICKET_KEEP_MS;
    for (const [id, entry] of this.entries) {
      if (entry.state !== "pending" && entry.settledAt < cutoff) this.entries.delete(id);
    }
  }
}
