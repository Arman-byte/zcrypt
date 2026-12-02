// Oblivious HTTP gateway (RFC 9458) in front of the anonymous relayer and the leaf indexer

import * as http from "http";
import type { CipherSuite } from "hpke";
import type { KeyConfigWithPrivate, OHTTPServer } from "ohttp-ts";
import { importEsm } from "../scripts/esm_import";
import { POW_HEADER } from "./request_pow";

export const OHTTP_KEYS_PATH = "/.well-known/ohttp-gateway";
export const OHTTP_GATEWAY_PATH = "/gateway";
export const OHTTP_KEYS_MEDIA_TYPE = "application/ohttp-keys";

/// Inner headers a target is allowed to see. Everything else is dropped.
const FORWARDED_HEADERS = ["content-type", POW_HEADER];
/// Statuses whose responses can't carry a body.
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
/// How long a target may take to answer.
const DEFAULT_UPSTREAM_TIMEOUT_MS = 180_000;

export function upstreamTimeoutFor(windowMs: number): number {
  return Math.max(DEFAULT_UPSTREAM_TIMEOUT_MS, 2 * windowMs + 60_000);
}

const loadHpke = () => importEsm<typeof import("hpke")>("hpke");
const loadOhttp = () => importEsm<typeof import("ohttp-ts")>("ohttp-ts");

export async function gatewaySuite(): Promise<CipherSuite> {
  const { CipherSuite, KEM_DHKEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM } = await loadHpke();
  return new CipherSuite(KEM_DHKEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM);
}

/// The gateway's key configuration, derived from a stored 32-byte secret.
export async function deriveGatewayKeyConfig(secret: Uint8Array, keyId = 1): Promise<KeyConfigWithPrivate> {
  if (secret.length !== 32) throw new Error("the gateway key secret must be exactly 32 bytes");
  const suite = await gatewaySuite();
  const { KeyConfig } = await loadOhttp();
  return KeyConfig.derive(suite, secret, keyId);
}

export async function serializeGatewayKeys(keyConfigs: KeyConfigWithPrivate[]): Promise<Uint8Array> {
  const { KeyConfig } = await loadOhttp();
  return KeyConfig.serializeMultiple(keyConfigs);
}

class BodyTooLarge extends Error {}

function readLimited(request: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

export async function createOhttpGateway(options: {
  keyConfig: KeyConfigWithPrivate;
  /// Inner request host → upstream base URL, e.g. `{ "relayer.anonymous": "http://127.0.0.1:8081" }`.
  targets: Record<string, string>;
  log?: (message: string) => void;
  /// Largest Binary HTTP message accepted or returned.
  maxMessageBytes?: number;
  upstreamTimeoutMs?: number;
}): Promise<http.Server> {
  const { OHTTPServer: Server, MediaType } = await loadOhttp();
  const maxMessageBytes = options.maxMessageBytes ?? 1024 * 1024;
  const gateway = new Server([options.keyConfig], { maxMessageSize: maxMessageBytes });
  const publishedKeys = Buffer.from(await serializeGatewayKeys([options.keyConfig]));

  async function forward(inner: Request): Promise<Response> {
    const refuse = (status: number, error: string) => Response.json({ error }, { status });

    let url: URL;
    try {
      url = new URL(inner.url);
    } catch {
      return refuse(400, "invalid target URL");
    }
    const upstream = Object.hasOwn(options.targets, url.host) ? options.targets[url.host] : undefined;
    if (!upstream) return refuse(403, "target not allowed through this gateway");
    if (inner.headers.has("authorization") || inner.headers.has("cookie")) {
      return refuse(400, "requests through this gateway must not carry credentials or cookies");
    }

    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const value = inner.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    const body = inner.method === "GET" || inner.method === "HEAD" ? undefined : await inner.arrayBuffer();

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetch(new URL(url.pathname + url.search, upstream), {
        method: inner.method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return refuse(502, "target unavailable");
    }
    const contentType = upstreamResponse.headers.get("content-type");
    const responseBody = NULL_BODY_STATUSES.has(upstreamResponse.status) ? null : await upstreamResponse.arrayBuffer();
    return new Response(responseBody, {
      status: upstreamResponse.status,
      headers: contentType ? { "content-type": contentType } : {},
    });
  }

  return http.createServer(async (request, response) => {
    const plain = (status: number, contentType: string, body: Buffer | string, extra: Record<string, string> = {}) => {
      response.writeHead(status, { "Content-Type": contentType, ...extra });
      response.end(body);
    };

    try {
      if (request.method === "GET" && request.url === OHTTP_KEYS_PATH) {
        return plain(200, OHTTP_KEYS_MEDIA_TYPE, publishedKeys, { "Cache-Control": "public, max-age=3600" });
      }
      if (request.method !== "POST" || request.url !== OHTTP_GATEWAY_PATH) return plain(404, "text/plain", "not found");

      // Encapsulation adds a header, the encapsulated key and a tag; 1 KiB covers it.
      const raw = await readLimited(request, maxMessageBytes + 1024);
      let decapsulated: Awaited<ReturnType<OHTTPServer["decapsulateRequest"]>>;
      try {
        decapsulated = await gateway.decapsulateRequest(
          new Request(`http://gateway.invalid${OHTTP_GATEWAY_PATH}`, {
            method: "POST",
            headers: { "content-type": String(request.headers["content-type"] ?? "") },
            body: new Uint8Array(raw),
          })
        );
      } catch {
        // Wrong media type, unknown key or failed decryption.
        return plain(400, "text/plain", "bad request");
      }

      const encapsulated = await decapsulated.context.encapsulateResponse(await forward(decapsulated.request));
      return plain(200, MediaType.RESPONSE, Buffer.from(await encapsulated.arrayBuffer()));
    } catch (err) {
      if (err instanceof BodyTooLarge) return plain(413, "text/plain", "request too large");
      // Log the failure, never the request: its contents are what this hop exists to see without recording.
      options.log?.(`ohttp gateway error: ${err instanceof Error ? err.name : "unknown"}`);
      if (!response.headersSent) plain(500, "text/plain", "internal error");
    }
  });
}

/// A pass-through relay for tests and local development ONLY.
export function createDevRelay(gatewayUrl: string, options: { onForward?: (body: Buffer, contentType: string) => void } = {}): http.Server {
  return http.createServer(async (request, response) => {
    try {
      if (request.method !== "POST") {
        response.writeHead(405);
        return response.end();
      }
      const body = await readLimited(request, 2 * 1024 * 1024);
      const contentType = String(request.headers["content-type"] ?? "");
      options.onForward?.(body, contentType);
      const upstream = await fetch(gatewayUrl, { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(body) });
      response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream" });
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (err) {
      if (!response.headersSent) response.writeHead(err instanceof BodyTooLarge ? 413 : 502);
      response.end();
    }
  });
}
