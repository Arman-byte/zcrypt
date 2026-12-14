import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import { DEMO_FAUCET_PORT, INDEXER_PORT, OHTTP_RELAY_PORT, RELAYER_PORT } from "./playground_common";
import { SANCTIONED_MESSAGE, sanctionedInTransaction } from "../federation/sanctions";
import { GEOBLOCK_MESSAGE, blockedCountry, geoblockFromEnv } from "../federation/geoblock";
import bs58 from "bs58";

const PORT = Number(process.env.DEMO_HOST_PORT ?? 18810);
const DIST = path.resolve(process.env.DEMO_HOST_DIST ?? path.join(__dirname, "..", "app", "dist-demo"));
const SOLANA_HTTP = { host: "127.0.0.1", port: 8899 };
/// The validator's pubsub port: web3.js confirms a transaction over it.
const SOLANA_WS = { host: "127.0.0.1", port: 8900 };

/// Requests per client per minute.
const REQUESTS_PER_MINUTE = 600;
const WEBSOCKETS_PER_CLIENT = 8;
/// Leaf pages come back large; what a page sends never is.
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RPC_BATCH = 20;
/// Testers get SOL from the faucet's /demo/sol, which counts it.
const REFUSED_RPC_METHODS = new Set(["requestAirdrop"]);

/// The services, by the path prefix the page uses (as vite.config.ts proxies them in dev).
const ROUTES: { prefix: string; port: number; strip: boolean }[] = [
  { prefix: "/relayer", port: RELAYER_PORT, strip: true },
  { prefix: "/indexer", port: INDEXER_PORT, strip: true },
  { prefix: "/ohttp-relay", port: OHTTP_RELAY_PORT, strip: true },
  { prefix: "/demo", port: DEMO_FAUCET_PORT, strip: false },
];

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".zkey": "application/octet-stream",
  ".woff2": "font/woff2",
};

const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);

const clientOf = (req: http.IncomingMessage) =>
  String(req.headers["cf-connecting-ip"] ?? "").trim() || req.socket.remoteAddress || "unknown";

/// A fixed one-minute window per client, forgotten when it ends.
const counts = new Map<string, { windowStart: number; count: number }>();
function allowed(client: string): boolean {
  const now = Date.now();
  const entry = counts.get(client);
  if (!entry || now - entry.windowStart >= 60_000) {
    counts.set(client, { windowStart: now, count: 1 });
    return true;
  }
  return ++entry.count <= REQUESTS_PER_MINUTE;
}
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [client, entry] of counts) if (entry.windowStart < cutoff) counts.delete(client);
}, 60_000).unref();

const openSockets = new Map<string, number>();

function refuse(res: http.ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "application/json", ...(status === 413 ? { connection: "close" } : {}) });
  res.end(JSON.stringify({ message }));
}

function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners("data");
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const GEOBLOCK = geoblockFromEnv(process.env.GEOBLOCK_COUNTRIES);

/// A transaction this host won't pass on: one signed or paid for by a sanctioned address.
function sanctionedSend(call: unknown): boolean {
  const { method, params } = (call ?? {}) as { method?: unknown; params?: unknown };
  if (method !== "sendTransaction" || !Array.isArray(params) || typeof params[0] !== "string") return false;
  const encoding = (params[1] as { encoding?: string } | undefined)?.encoding ?? "base58";
  let bytes: Buffer;
  try {
    bytes = encoding === "base64" ? Buffer.from(params[0], "base64") : Buffer.from(bs58.decode(params[0]));
  } catch {
    return false;
  }
  return sanctionedInTransaction(bytes) !== null;
}

/// Why a Solana RPC body is refused, or null to send it on.
function rpcProblem(body: Buffer): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return "not JSON-RPC";
  }
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (calls.length > MAX_RPC_BATCH) return `at most ${MAX_RPC_BATCH} calls per batch`;
  for (const call of calls) {
    const method = (call as { method?: unknown })?.method;
    if (typeof method !== "string") return "not JSON-RPC";
    if (REFUSED_RPC_METHODS.has(method)) return `${method} isn't offered here — use the demo's "Get test SOL" button`;
    if (sanctionedSend(call)) return SANCTIONED_MESSAGE;
  }
  return null;
}

/// Sends the request on with the body already read, and streams the answer back.
function forward(req: http.IncomingMessage, res: http.ServerResponse, port: number, upstreamPath: string, body: Buffer, client: string) {
  const headers: http.OutgoingHttpHeaders = {
    "content-type": req.headers["content-type"] ?? "application/octet-stream",
    accept: req.headers.accept ?? "*/*",
    "content-length": body.length,
    "x-forwarded-for": client,
  };
  const upstream = http.request(
    { host: "127.0.0.1", port, method: req.method, path: upstreamPath, headers },
    (answer) => {
      const passed: http.OutgoingHttpHeaders = {};
      for (const name of ["content-type", "content-length", "cache-control"]) {
        if (answer.headers[name] !== undefined) passed[name] = answer.headers[name];
      }
      res.writeHead(answer.statusCode ?? 502, passed);
      answer.pipe(res);
    }
  );
  upstream.on("error", () => {
    if (!res.headersSent) refuse(res, 502, "that part of the demo isn't answering right now — try again in a minute");
    else res.destroy();
  });
  upstream.end(body);
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  if (req.method !== "GET" && req.method !== "HEAD") return refuse(res, 405, "method not allowed");
  // The app routes with a hash (HashRouter), so every page is index.html.
  const relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  const file = path.resolve(DIST, relative);
  if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return refuse(res, 404, "not found");
  }
  const headers: http.OutgoingHttpHeaders = {
    "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "content-length": fs.statSync(file).size,
    "cache-control": relative.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    // The page holds a wallet key: nobody else's page may frame it.
    "x-frame-options": "DENY",
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const client = clientOf(req);
  // Cloudflare's country for the visitor; never logged or stored.
  if (blockedCountry(req.headers, GEOBLOCK)) return refuse(res, 451, GEOBLOCK_MESSAGE);
  if (!allowed(client)) return refuse(res, 429, "too many requests — slow down a little");
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (url.pathname === "/solana" || url.pathname === "/solana/") {
      if (req.method !== "POST") return refuse(res, 405, "Solana RPC is POST only");
      const body = await readBody(req);
      if (!body) return refuse(res, 413, "request too large");
      const problem = rpcProblem(body);
      if (problem) return refuse(res, 400, problem);
      return forward(req, res, SOLANA_HTTP.port, "/", body, client);
    }
    const route = ROUTES.find(({ prefix }) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
    if (route) {
      const body = await readBody(req);
      if (!body) return refuse(res, 413, "request too large");
      const rest = route.strip ? url.pathname.slice(route.prefix.length) || "/" : url.pathname;
      return forward(req, res, route.port, rest + url.search, body, client);
    }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    log(`${url.pathname} failed: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) refuse(res, 500, "something went wrong");
  }
});

server.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
  const client = clientOf(req);
  if (blockedCountry(req.headers, GEOBLOCK)) {
    socket.end("HTTP/1.1 451 Unavailable For Legal Reasons\r\n\r\n");
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  const open = openSockets.get(client) ?? 0;
  if ((url.pathname !== "/solana" && url.pathname !== "/solana/") || open >= WEBSOCKETS_PER_CLIENT || !allowed(client)) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  openSockets.set(client, open + 1);
  const release = () => {
    const left = (openSockets.get(client) ?? 1) - 1;
    if (left <= 0) openSockets.delete(client);
    else openSockets.set(client, left);
  };
  const upstream = net.connect(SOLANA_WS.port, SOLANA_WS.host, () => {
    const lines = [`GET / HTTP/1.1`, `Host: ${SOLANA_WS.host}:${SOLANA_WS.port}`];
    for (const name of ["upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"]) {
      const value = req.headers[name];
      if (value !== undefined) lines.push(`${name}: ${value}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  let released = false;
  const close = () => {
    if (!released) {
      released = true;
      release();
    }
    socket.destroy();
    upstream.destroy();
  };
  upstream.on("error", close);
  upstream.on("close", close);
  socket.on("error", close);
  socket.on("close", close);
});

if (!fs.existsSync(path.join(DIST, "index.html"))) {
  console.error(`no app build in ${DIST} — scripts/demo_public.sh up builds it`);
  process.exit(1);
}
server.listen(PORT, "127.0.0.1", () => log(`demo host on http://127.0.0.1:${PORT}, serving ${DIST}`));
