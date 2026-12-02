// The browser app's Oblivious HTTP transport (app/src/api/oblivious.ts).

import { assert } from "chai";
import * as http from "http";
import { keysFromHex, obliviousTransport } from "../app/src/api/oblivious";
import { RelayerClient } from "../app/src/api/relayer";
import {
  OHTTP_GATEWAY_PATH,
  OHTTP_KEYS_PATH,
  createDevRelay,
  createOhttpGateway,
  deriveGatewayKeyConfig,
} from "../federation/ohttp_gateway";
import { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST } from "../federation/ohttp_targets";

const GATEWAY_SECRET = new Uint8Array(32).fill(7);
/// A second gateway's secret, for the client that pinned the wrong key.
const OTHER_SECRET = new Uint8Array(32).fill(9);

/// What one of the two upstreams was asked for.
interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function upstream(answer: (seen: Seen) => { status?: number; body: unknown }): { server: http.Server; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const record = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body };
      seen.push(record);
      const { status = 200, body: answered } = answer(record);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(answered));
    });
  });
  return { server, seen };
}

const listen = (server: http.Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

describe("the app's oblivious transport", () => {
  const servers: http.Server[] = [];
  let relayUrl: string;
  let deadRelayUrl: string;
  let pinnedKeysHex: string;
  let otherKeysHex: string;
  let relayerSeen: Seen[];
  let indexerSeen: Seen[];
  /// Every encapsulated body the relay forwarded, as it saw it.
  let relayCarried: Buffer[];

  before(async () => {
    const relayerUpstream = upstream(() => ({
      body: { programId: "5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4", relayer: "r", pow: null, submission: null, fees: [], federation: null, signature: "sig" },
    }));
    const indexerUpstream = upstream(() => ({ body: { assets: [{ assetId: 40, total: 3 }] } }));
    relayerSeen = relayerUpstream.seen;
    indexerSeen = indexerUpstream.seen;
    servers.push(relayerUpstream.server, indexerUpstream.server);
    const relayerPort = await listen(relayerUpstream.server);
    const indexerPort = await listen(indexerUpstream.server);

    const gateway = await createOhttpGateway({
      keyConfig: await deriveGatewayKeyConfig(GATEWAY_SECRET),
      targets: {
        [RELAYER_TARGET_HOST]: `http://127.0.0.1:${relayerPort}`,
        [INDEXER_TARGET_HOST]: `http://127.0.0.1:${indexerPort}`,
      },
    });
    servers.push(gateway);
    const gatewayPort = await listen(gateway);

    relayCarried = [];
    const relay = createDevRelay(`http://127.0.0.1:${gatewayPort}${OHTTP_GATEWAY_PATH}`, {
      onForward: (body) => relayCarried.push(body),
    });
    servers.push(relay);
    relayUrl = `http://127.0.0.1:${await listen(relay)}`;

    const dead = http.createServer();
    const deadPort = await listen(dead);
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    deadRelayUrl = `http://127.0.0.1:${deadPort}`;

    // Read off the running gateway, as a client pins what is served rather than what it re-derived.
    const published = await fetch(`http://127.0.0.1:${gatewayPort}${OHTTP_KEYS_PATH}`);
    pinnedKeysHex = Buffer.from(await published.arrayBuffer()).toString("hex");
    const { serializeGatewayKeys } = await import("../federation/ohttp_gateway");
    otherKeysHex = Buffer.from(await serializeGatewayKeys([await deriveGatewayKeyConfig(OTHER_SECRET)])).toString("hex");
  });

  after(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  const transport = (options: { relayUrl?: string; keysHex?: string } = {}) =>
    obliviousTransport({
      relayUrl: options.relayUrl ?? relayUrl,
      keys: async () => keysFromHex(options.keysHex ?? pinnedKeysHex),
    });

  it("names the hosts the gateway allowlists, and reaches each of them", async () => {
    const path = transport();
    assert.equal(path.relayerUrl, `https://${RELAYER_TARGET_HOST}`);
    assert.equal(path.indexerUrl, `https://${INDEXER_TARGET_HOST}`);

    const before = { relayer: relayerSeen.length, indexer: indexerSeen.length };
    const info = await (await path.fetch(`${path.relayerUrl}/v1/info`)).json();
    assert.equal((info as { relayer: string }).relayer, "r");
    const assets = await (await path.fetch(`${path.indexerUrl}/v1/assets?asset=40`)).json();
    assert.deepEqual((assets as { assets: unknown[] }).assets, [{ assetId: 40, total: 3 }]);

    assert.equal(relayerSeen.length, before.relayer + 1, "the relayer upstream answered exactly one request");
    assert.equal(indexerSeen.length, before.indexer + 1, "and the indexer its own");
    assert.equal(relayerSeen[relayerSeen.length - 1].url, "/v1/info");
    assert.equal(indexerSeen[indexerSeen.length - 1].url, "/v1/assets?asset=40");
  });

  it("is a drop-in for the relayer client, and posts a body through", async () => {
    const path = transport();
    const client = new RelayerClient(path.relayerUrl, path.fetch);
    const info = await client.info();
    assert.equal(info.programId, "5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4");

    await client.joinSplit({ assetId: 40, fee: "1", owed: "1", root: [1], nullifiers: [], commitments: [], notes: [], proofA: [], proofB: [], proofC: [], ephemeralPubkey: [], iv: [], ciphertext: [], tag: [] } as never);
    const posted = relayerSeen[relayerSeen.length - 1];
    assert.equal(posted.method, "POST");
    // The ticket opt-in rides the URL through the gateway (federation/relayer_server.ts).
    assert.equal(posted.url, "/v1/join-split?ticket=1");
    assert.equal(JSON.parse(posted.body).assetId, 40);
  });

  it("shows the relay ciphertext, and the target nothing that identifies the caller", async () => {
    const path = transport();
    relayCarried.length = 0;
    await path.fetch(`${path.relayerUrl}/v1/join-split`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ marker: "a-string-only-the-relayer-should-see" }),
    });

    assert.equal(relayCarried.length, 1, "the relay forwarded one message");
    assert.notInclude(relayCarried[0].toString("latin1"), "a-string-only-the-relayer-should-see");
    assert.notInclude(relayCarried[0].toString("latin1"), "/v1/join-split");

    const seen = relayerSeen[relayerSeen.length - 1];
    assert.include(seen.body, "a-string-only-the-relayer-should-see");
    for (const header of ["cookie", "authorization", "referer", "origin"]) {
      assert.isUndefined(seen.headers[header], `the target saw a ${header} header`);
    }
  });

  it("does not contact the operator when the relay is unreachable", async () => {
    const path = transport({ relayUrl: deadRelayUrl });
    const before = relayerSeen.length;
    try {
      await path.fetch(`${path.relayerUrl}/v1/info`);
      assert.fail("a dead relay must not resolve");
    } catch (err) {
      assert.equal((err as Error).name, "ObliviousHttpError");
      assert.include((err as Error).message, "won't fall back");
    }
    assert.equal(relayerSeen.length, before, "nothing reached the relayer");
  });

  it("gives up rather than send to a gateway whose key this build didn't pin", async () => {
    const path = transport({ keysHex: otherKeysHex });
    const before = relayerSeen.length;
    try {
      await path.fetch(`${path.relayerUrl}/v1/info`);
      assert.fail("the gateway can't decrypt this and must not be obeyed");
    } catch (err) {
      assert.equal((err as Error).name, "ObliviousHttpError");
      assert.include((err as Error).message, "didn't recognise the key");
    }
    assert.equal(relayerSeen.length, before, "nothing reached the relayer");
  });

  it("drops the cached client after a key mismatch, so a retry re-reads the source", async () => {
    let asked = 0;
    const path = obliviousTransport({
      relayUrl,
      keys: async () => {
        asked += 1;
        // Wrong the first time, right the second.
        return keysFromHex(asked === 1 ? otherKeysHex : pinnedKeysHex);
      },
    });
    await path.fetch(`${path.relayerUrl}/v1/info`).then(
      () => assert.fail("the first attempt was sealed to the wrong key"),
      (err: Error) => assert.equal(err.name, "ObliviousHttpError")
    );
    const answer = await path.fetch(`${path.relayerUrl}/v1/info`);
    assert.equal(answer.status, 200, "the retry rebuilt the client and got through");
    assert.equal(asked, 2, "the key source was asked again");
  });

  it("reads a pinned key document from hex, and refuses one that isn't", () => {
    assert.equal(Buffer.from(keysFromHex(pinnedKeysHex)).toString("hex"), pinnedKeysHex);
    assert.equal(Buffer.from(keysFromHex(`0x${pinnedKeysHex}`)).toString("hex"), pinnedKeysHex);
    for (const bad of ["", "abc", "zz", "  "]) {
      assert.throws(() => keysFromHex(bad), /even-length hex/);
    }
  });

  it("surfaces the relay's own failure as the relay's, not the relayer's", async () => {
    const refusing = http.createServer((_request, response) => {
      response.writeHead(502);
      response.end();
    });
    servers.push(refusing);
    const port = await listen(refusing);
    const path = transport({ relayUrl: `http://127.0.0.1:${port}` });
    try {
      await path.fetch(`${path.relayerUrl}/v1/info`);
      assert.fail("a refusing relay must not resolve");
    } catch (err) {
      assert.equal((err as Error).name, "ObliviousHttpError");
      assert.include((err as Error).message, "privacy relay");
      assert.include((err as Error).message, "502");
    }

    const client = new RelayerClient(path.relayerUrl, path.fetch);
    const failure = await client.info().then(() => null, (err: Error) => err);
    assert.include(failure!.message, "privacy relay");
    assert.notInclude(failure!.message, "is it running?");
  });
});
