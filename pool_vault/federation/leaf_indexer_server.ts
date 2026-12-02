// HTTP front for the AssetLeafIndexer.

import * as http from "http";
import { AssetLeafIndexer, LeafIndexerError } from "./leaf_indexer";

export function createLeafIndexerServer(
  assets: AssetLeafIndexer,
  options: {
    allowedOrigin?: string;
    log?: (message: string) => void;
    /// Seconds browsers/CDNs may cache a page.
    cacheSeconds?: number;
  } = {}
): http.Server {
  return http.createServer(async (request, response) => {
    const reply = (status: number, body: unknown, cacheable = false) => {
      response.writeHead(status, {
        "Content-Type": "application/json",
        ...(cacheable ? { "Cache-Control": `public, max-age=${options.cacheSeconds ?? 10}` } : {}),
        ...(options.allowedOrigin
          ? {
              "Access-Control-Allow-Origin": options.allowedOrigin,
              "Access-Control-Allow-Headers": "Content-Type",
              "Access-Control-Allow-Methods": "GET, OPTIONS",
            }
          : {}),
      });
      response.end(JSON.stringify(body));
    };

    try {
      if (request.method === "OPTIONS") return reply(204, {});
      if (request.method !== "GET") return reply(405, { error: "method not allowed" });

      const url = new URL(request.url ?? "/", "http://localhost");

      if (url.pathname === "/v1/assets") {
        return reply(200, { assets: await assets.assets() }, true);
      }

      if (url.pathname === "/v1/asset-leaves") {
        // Reject anything that looks like a per-note lookup outright, rather than ignoring it.
        for (const forbidden of ["leaf", "commitment", "nullifier", "nullifierHash", "index", "note"]) {
          if (url.searchParams.has(forbidden)) {
            return reply(400, {
              error:
                `this endpoint never accepts '${forbidden}': it serves whole assets so the ` +
                `server cannot learn which note you are spending. Sync the asset and build the path locally.`,
            });
          }
        }
        const assetParam = url.searchParams.get("asset");
        if (assetParam === null) return reply(400, { error: "missing 'asset'" });
        const assetId = Number(assetParam);
        const fromIndex = Number(url.searchParams.get("fromIndex") ?? 0);
        if (!Number.isFinite(assetId) || !Number.isFinite(fromIndex)) {
          return reply(400, { error: "'asset' and 'fromIndex' must be numbers" });
        }
        return reply(200, await assets.assetLeaves(assetId, fromIndex), true);
      }

      return reply(404, { error: "not found" });
    } catch (err) {
      if (err instanceof LeafIndexerError) return reply(err.status, { error: err.message });
      options.log?.(`leaf indexer error on ${request.method} ${request.url}: ${err instanceof Error ? err.stack : String(err)}`);
      return reply(500, { error: "internal error" });
    }
  });
}
