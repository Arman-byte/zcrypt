import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import * as path from "path";
import * as fs from "fs";
import { createRequire } from "module";

const require = createRequire(import.meta.url);

const repoRoot = path.resolve(__dirname, "..");

function playgroundBridge() {
  const files: Record<string, string> = {
    "/__playground/stack": "stack.json",
    "/__playground/user-key": "keys/user.json",
    "/__playground/federation-status": "federation-status.json",
  };
  // The local chain's own RPCs (scripts/zcash_regtest.sh).
  const ZEBRA = "http://127.0.0.1:29232";
  const USER_ZALLET = "http://127.0.0.1:50233";
  const RPC_AUTH = "Basic " + Buffer.from("zebra:zebra").toString("base64");

  const rpc = async (url: string, method: string, params: unknown[] = []) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: RPC_AUTH },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const answer = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (answer.error) throw new Error(answer.error.message ?? JSON.stringify(answer.error));
    return answer.result;
  };

  const readBody = (req: { on: (event: string, fn: (chunk?: any) => void) => void }): Promise<any> =>
    new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });

  return {
    name: "playground-bridge",
    apply: "serve" as const,
    configureServer(server: { middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void } }) {
      server.middlewares.use(async (req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        const json = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };

        if (url === "/__playground/near-pay") {
          try {
            const stackFile = path.join(repoRoot, ".playground", "stack.json");
            const stack = fs.existsSync(stackFile) ? JSON.parse(fs.readFileSync(stackFile, "utf8")) : {};
            if (!stack.oneClickUrl) return json(409, { error: "the playground runs no fake 1Click (PLAYGROUND_NEAR=off?)" });
            const response = await fetch(`${stack.oneClickUrl}/playground/pay`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(await readBody(req)),
            });
            const answer = (await response.json()) as { message?: string };
            return response.ok ? json(200, answer) : json(response.status, { error: answer.message ?? `HTTP ${response.status}` });
          } catch (err) {
            return json(502, { error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (
          url === "/__playground/mine" ||
          url === "/__playground/send" ||
          url === "/__playground/log" ||
          url === "/__playground/new-address"
        ) {
          try {
            if (url === "/__playground/log") {
              const file = path.join(repoRoot, ".playground", "federation.log");
              const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : [];
              return json(200, { lines: lines.slice(-40) });
            }
            const stackFile = path.join(repoRoot, ".playground", "stack.json");
            const stack = fs.existsSync(stackFile) ? JSON.parse(fs.readFileSync(stackFile, "utf8")) : {};
            const network = stack.zcashNetwork;
            if (network === "testnet") {
              return json(409, { error: "the playground is on Zcash testnet: nothing here mines or sends — use your own wallet app" });
            }
            if (network === "off") {
              return json(409, { error: "the playground runs without Zcash (--no-zcash): nothing here mines or sends" });
            }
            const body = await readBody(req);
            if (url === "/__playground/new-address") {
              // A fresh shielded address in the playground user's own wallet, for a refund or a payout.
              const { address } = (await rpc(USER_ZALLET, "z_getaddressforaccount", [
                stack.userAccount ?? body.accountUuid,
                ["orchard"],
                Date.now(),
              ])) as { address: string };
              return json(200, { address });
            }
            if (url === "/__playground/mine") {
              const blocks = Number(body.blocks ?? 1);
              await rpc(ZEBRA, "generate", [blocks]);
              return json(200, { height: await rpc(ZEBRA, "getblockcount") });
            }
            const { toAddress, amountZat, memoHex } = body;
            const opid = await rpc(USER_ZALLET, "z_sendmany", [
              stack.userAddress ?? body.fromAddress,
              [{ address: toAddress, amount: Number(amountZat) / 1e8, memo: memoHex }],
              null,
              null,
              "FullPrivacy",
            ]);
            return json(200, { opid });
          } catch (err) {
            return json(502, { error: err instanceof Error ? err.message : String(err) });
          }
        }

        const name = files[url];
        if (!name) return next();
        const file = path.join(repoRoot, ".playground", name);
        if (name === "keys/user.json" && !fs.existsSync(file)) {
          const { Keypair } = require("@solana/web3.js");
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify([...Keypair.generate().secretKey]));
        }
        if (!fs.existsSync(file)) {
          res.statusCode = 404;
          res.setHeader("content-type", "application/json");
          return res.end(JSON.stringify({ error: `no ${name}: is ./scripts/playground.sh up running?` }));
        }
        res.setHeader("content-type", "application/json");
        res.end(fs.readFileSync(file, "utf8"));
      });
    },
  };
}

/// The proving circuit lives in ../circuits — 15.2 MB for the typed join-split.
function circuitArtifacts() {
  const files: Record<string, string> = {
    "/circuits/joinsplit_typed.wasm": "joinsplit_typed_js/joinsplit_typed.wasm",
    "/circuits/joinsplit_typed_final.zkey": "joinsplit_typed_final.zkey",
  };
  const typeOf = (url: string) => (url.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
  return {
    name: "circuit-artifacts",
    configureServer(server: { middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void } }) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        const name = files[url];
        if (!name) return next();
        const file = path.join(repoRoot, "circuits", name);
        if (!fs.existsSync(file)) {
          res.statusCode = 404;
          return res.end(`missing ${file} — build it with circuits/build_joinsplit_typed_circuit.sh`);
        }
        res.setHeader("content-type", typeOf(url));
        res.end(fs.readFileSync(file));
      });
    },
    generateBundle(this: { emitFile: (file: { type: "asset"; fileName: string; source: Buffer }) => void }) {
      for (const [url, name] of Object.entries(files)) {
        this.emitFile({
          type: "asset",
          fileName: url.replace(/^\//, ""),
          source: fs.readFileSync(path.join(repoRoot, "circuits", name)),
        });
      }
    },
  };
}

export default defineConfig(({ isSsrBuild, mode }) => {
  const playground = (process.env.VITE_PLAYGROUND ?? (mode === "development" ? "1" : "0")) === "1";
  // The testnet demo's wallet and faucet buttons (src/demo.ts): a page that holds a key of its own.
  const demo = (process.env.VITE_DEMO ?? (playground ? "1" : "0")) === "1";
  return {
  plugins: [react(), playgroundBridge(), ...(isSsrBuild ? [] : [circuitArtifacts()])],
  define: {
    __PLAYGROUND__: JSON.stringify(playground),
    __DEMO__: JSON.stringify(demo),
    ...(isSsrBuild
      ? {}
      : {
        // Node's `global`, which some of those dependencies expect.
        global: "globalThis",
        // `scripts/sol_pool.ts` builds the circuit paths from __dirname.
        __dirname: JSON.stringify("/"),
      }),
  },
  resolve: {
    alias: {
      "@repo": repoRoot,
      // The shared modules and @solana/web3.js are written for Node.
      ...(isSsrBuild
        ? {}
        : Object.fromEntries(
            [
              ["buffer", "buffer"],
              ["process", "process/browser"],
              ["crypto", "crypto-browserify"],
              ["stream", "stream-browserify"],
              ["path", "path-browserify"],
              ["assert", "assert"],
              ["events", "events"],
              ["vm", "vm-browserify"],
            ].map(([name, pkg]) => [name, path.join(__dirname, "node_modules", pkg)])
          )),
    },
  },
  server: {
    port: 5173,
    // The shared modules live outside this package.
    fs: { allow: [repoRoot] },
    proxy: {
      "/relayer": { target: "http://127.0.0.1:18802", rewrite: (url: string) => url.replace(/^\/relayer/, "") },
      "/indexer": { target: "http://127.0.0.1:18801", rewrite: (url: string) => url.replace(/^\/indexer/, "") },
      "/solana": { target: "http://127.0.0.1:8899", rewrite: (url: string) => url.replace(/^\/solana/, "") },
      // The playground's OHTTP relay (scripts/playground_serve.ts).
      "/ohttp-relay": { target: "http://127.0.0.1:18804", rewrite: () => "/" },
      // The demo's faucet (scripts/demo_faucet.ts), whose routes are /demo/*.
      "/demo": { target: "http://127.0.0.1:18806" },
    },
  },
  worker: { format: "es" as const },
  build: {
    target: "es2022",
    // The proving artifacts are fetched at runtime, not bundled.
    assetsInlineLimit: 0,
    ...(isSsrBuild ? { rollupOptions: { output: { format: "cjs" as const, entryFileNames: "[name].cjs" } } } : {}),
  },
  };
});
