// Loads the built page the way a browser would, and reports what it rendered or what it threw.

import { execFile } from "child_process";
import { createServer } from "http";
import { readFileSync, existsSync } from "fs";
import * as path from "path";

const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const DIST = path.resolve(process.cwd(), "dist");

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".zkey": "application/octet-stream",
};

const LIVE = process.argv.includes("--live");
/// Put the page's relayer and indexer traffic through a real gateway and relay.
const OHTTP = process.argv.includes("--ohttp");
/// Fixed, because this is a local check and the page has to pin something.
const OHTTP_DEV_SECRET = new Uint8Array(32).fill(11);
const UPSTREAM: Record<string, string> = {
  "/relayer": "http://127.0.0.1:18802",
  "/indexer": "http://127.0.0.1:18801",
  "/solana": "http://127.0.0.1:8899",
};

async function forward(request: { method?: string; headers: Record<string, unknown> }, url: string, body: Buffer) {
  const prefix = Object.keys(UPSTREAM).find((candidate) => url === candidate || url.startsWith(`${candidate}/`))!;
  const response = await fetch(`${UPSTREAM[prefix]}${url.slice(prefix.length) || "/"}`, {
    method: request.method ?? "GET",
    headers: { "content-type": "application/json" },
    body: request.method === "POST" ? new Uint8Array(body) : undefined,
  });
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
}

function stubApi(url: string): { status: number; body: string } | null {
  if (url.endsWith("/v1/info")) {
    return {
      status: 200,
      body: JSON.stringify({
        programId: "5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4",
        relayer: "61K4y4zBDCdPB4wFrs4M21sxMExMHjtTr7FCLQdmABbL",
        pow: null,
        submission: { assets: [40], opsPerWindow: 4, windowMs: 60_000 },
        fees: [{ assetId: 40, minFeeBaseUnits: "10000" }],
        federation: {
          version: 3,
          updatedAt: Math.floor(Date.now() / 1000),
          zcashDepositAddress: "uregtest1examplestubaddress",
          entry: { feeBps: 100 },
          exit: { feeBps: 0 },
          minConfirmations: 10,
        },
      }),
    };
  }
  if (url.endsWith("/v1/assets")) return { status: 200, body: JSON.stringify({ assets: [{ assetId: 40, total: 0 }] }) };
  if (url.includes("/__playground/")) return { status: 404, body: JSON.stringify({ error: "no local stack in this check" }) };
  return null;
}


/// The gateway, a relay in front of it, and a server holding the stubs that only the gateway can reach.
async function serveOblivious(): Promise<{
  keysHex: string;
  post: (body: Buffer) => Promise<{ status: number; body: Buffer; contentType: string }>;
  reached: () => string[];
  carried: () => number;
  close: () => void;
}> {
  const { createDevRelay, createOhttpGateway, deriveGatewayKeyConfig, OHTTP_GATEWAY_PATH, OHTTP_KEYS_PATH } = await import(
    "@repo/federation/ohttp_gateway"
  );
  const { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST } = await import("@repo/federation/ohttp_targets");

  const reached: string[] = [];
  const api = createServer((request, response) => {
    const url = (request.url ?? "/").split("?")[0];
    reached.push(url);
    const stub = stubApi(url);
    response.writeHead(stub ? stub.status : 404, { "content-type": "application/json" });
    response.end(stub ? stub.body : JSON.stringify({ error: "no stub" }));
  });
  const apiPort = await listenOn(api);

  const gateway = await createOhttpGateway({
    keyConfig: await deriveGatewayKeyConfig(OHTTP_DEV_SECRET),
    targets: { [RELAYER_TARGET_HOST]: `http://127.0.0.1:${apiPort}`, [INDEXER_TARGET_HOST]: `http://127.0.0.1:${apiPort}` },
  });
  const gatewayPort = await listenOn(gateway);

  let carried = 0;
  const relay = createDevRelay(`http://127.0.0.1:${gatewayPort}${OHTTP_GATEWAY_PATH}`, { onForward: () => (carried += 1) });
  const relayPort = await listenOn(relay);

  const published = await fetch(`http://127.0.0.1:${gatewayPort}${OHTTP_KEYS_PATH}`);
  const keysHex = Buffer.from(await published.arrayBuffer()).toString("hex");

  return {
    keysHex,
    post: async (body) => {
      const answer = await fetch(`http://127.0.0.1:${relayPort}/`, {
        method: "POST",
        headers: { "content-type": "message/ohttp-req" },
        body: new Uint8Array(body),
      });
      return {
        status: answer.status,
        body: Buffer.from(await answer.arrayBuffer()),
        contentType: answer.headers.get("content-type") ?? "application/octet-stream",
      };
    },
    reached: () => reached,
    carried: () => carried,
    close: () => {
      api.close();
      gateway.close();
      relay.close();
    },
  };
}

const listenOn = (server: import("http").Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

async function main(): Promise<void> {
  if (!existsSync(path.join(DIST, "index.html"))) {
    throw new Error("no dist/index.html — run `npm run build` first");
  }

  const oblivious = OHTTP ? await serveOblivious() : null;

  const server = createServer(async (request, response) => {
    const url = (request.url ?? "/").split("?")[0];

    if (oblivious) {
      // The relay, as the dev server proxies it.
      if (url === "/ohttp-relay") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const answer = await oblivious.post(Buffer.concat(chunks));
        response.writeHead(answer.status, { "content-type": answer.contentType });
        return response.end(answer.body);
      }
      // The page reads the pinned key from here, as it does from a running playground's stack.json.
      if (url === "/__playground/stack") {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(
          JSON.stringify({
            programId: "5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4",
            relayer: "61K4y4zBDCdPB4wFrs4M21sxMExMHjtTr7FCLQdmABbL",
            complianceRawPubHex: "00".repeat(32),
            zcashNetwork: "regtest",
            federationAddress: "uregtest1examplestubaddress",
            userAccount: null,
            userAddress: null,
            ohttpKeysHex: oblivious.keysHex,
          })
        );
      }
    }

    if (LIVE && Object.keys(UPSTREAM).some((prefix) => url === prefix || url.startsWith(`${prefix}/`))) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      try {
        const answer = await forward(request as never, (request.url ?? "/").split("#")[0], Buffer.concat(chunks));
        response.writeHead(answer.status, { "content-type": "application/json" });
        return response.end(answer.body);
      } catch (err) {
        response.writeHead(502, { "content-type": "application/json" });
        return response.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    }

    const stub = oblivious ? null : stubApi(url);
    if (stub) {
      response.writeHead(stub.status, { "content-type": "application/json" });
      return response.end(stub.body);
    }
    const file = path.join(DIST, url === "/" ? "index.html" : url);
    if (!file.startsWith(DIST) || !existsSync(file)) {
      response.writeHead(404);
      return response.end("not found");
    }
    response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    response.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  if (!existsSync(CHROME)) {
    server.close();
    throw new Error(`no headless browser at ${CHROME} — set CHROME_PATH`);
  }

  const dom = await new Promise<string>((resolve, reject) => {
    execFile(
      CHROME,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        // Long enough for the module graph, React and the first fetches.
        "--virtual-time-budget=8000",
        "--dump-dom",
        `http://127.0.0.1:${port}/${OHTTP ? "#/trust" : ""}`,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout))
    );
  });
  server.close();
  oblivious?.close();

  // What the page put inside #root, as text.
  const rendered = dom.slice(dom.indexOf('<div id="root">'));
  const text = rendered
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const headings = [...dom.matchAll(/<h[12][^>]*>([^<]*)<\/h[12]>/g)].map((match) => match[1]);

  if (text === "") {
    console.error("the page rendered nothing: #root is empty (this is the white page)");
    console.error("run it with a visible browser to see the console error, or check the served bundle");
    process.exit(1);
  }
  console.log(`the page rendered ${text.length} characters`);
  console.log(`sections: ${headings.join(" · ")}`);

  if (oblivious) {
    const problems: string[] = [];
    if (oblivious.carried() === 0) problems.push("the relay carried nothing: the page never used the oblivious path");
    if (!oblivious.reached().includes("/v1/info")) problems.push("the relayer stub was never reached through the gateway");
    if (!oblivious.reached().includes("/v1/assets")) problems.push("the indexer stub was never reached through the gateway");
    if (!text.includes("through a privacy relay")) problems.push("the page doesn't tell the user its requests go through a relay");
    if (problems.length > 0) {
      for (const problem of problems) console.error(`FAILED: ${problem}`);
      process.exit(1);
    }
    console.log(
      `oblivious: ${oblivious.carried()} encapsulated request(s) through the relay, ` +
        `reaching ${[...new Set(oblivious.reached())].join(", ")} — and the page says so`
    );
  }

  console.log(`\nwhat a visitor sees:\n${text.slice(0, 400)}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
