import { assert } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import { AssetLeafIndexer } from "../federation/leaf_indexer";
import { OHTTP_GATEWAY_PATH, OHTTP_KEYS_MEDIA_TYPE, OHTTP_KEYS_PATH, createDevRelay, deriveGatewayKeyConfig, serializeGatewayKeys } from "../federation/ohttp_gateway";
import { AnonymousRelayerApi } from "../federation/relayer_server";
import { POW_HEADER, solvePow } from "../federation/request_pow";
import { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST, ServeStack, serve } from "../federation/serve";
import { ObliviousHttpClient, samePublishedKeys } from "../scripts/oblivious_fetch";

const POW = { difficultyBits: 8, bucketSeconds: 60 };
const SECRET = new Uint8Array(32).fill(3);

describe("the federation's public side as one process", function () {
  this.timeout(30_000);

  const spends: any[] = [];
  let status: unknown | null = null;
  let stack: ServeStack;
  let relayUrl: string;
  let relay: http.Server;
  let client: ObliviousHttpClient;

  const relayer: AnonymousRelayerApi = {
    info: () => ({ programId: "program", relayer: "relayer-key", submission: null, fees: [] }),
    joinSplit: async (body) => {
      spends.push(body);
      return "signature-join-split";
    },
    vaultOp: async () => "signature-vault-op",
  };
  // Only the two routes the indexer server serves; an asset's leaves are whatever this hands back.
  const indexer = {
    assets: async () => [{ assetId: 40, total: 1 }],
    assetLeaves: async (assetId: number, fromIndex = 0) => ({
      assetId,
      fromIndex,
      total: 1,
      leaves: [{ index: 0, leaf: "aa", note: "bb", nullifier: "cc" }],
    }),
  } as unknown as AssetLeafIndexer;

  before(async () => {
    stack = await serve({
      relayer,
      indexer,
      relayerPort: 0,
      indexerPort: 0,
      gateway: { port: 0, secret: SECRET },
      pow: POW,
      federationStatus: () => status,
    });
    relay = createDevRelay(`http://127.0.0.1:${stack.ports.gateway}${OHTTP_GATEWAY_PATH}`);
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    client = await ObliviousHttpClient.create(stack.publishedKeys!, relayUrl);
  });

  after(async () => {
    await new Promise((resolve) => relay.close(resolve));
    await stack.close();
  });

  it("refuses to bind anywhere but loopback unless the operator insists", async () => {
    // It throws before anything listens, so this opens no public port.
    let refused = "";
    try {
      await serve({ relayer, indexer, bindAddress: "0.0.0.0", relayerPort: 0, indexerPort: 0 });
    } catch (err) {
      refused = err instanceof Error ? err.message : String(err);
    }
    assert.include(refused, "refusing to bind 0.0.0.0");
    assert.include(refused, "ALLOW_PUBLIC_BIND", "and says how to override it deliberately");
  });

  it("serves the relayer and the indexer on their own loopback ports", async () => {
    const info = await (await fetch(`http://127.0.0.1:${stack.ports.relayer}/v1/info`)).json();
    assert.equal(info.programId, "program");
    assert.isNull(info.federation, "no federation status until run.ts has written a fresh one");

    const assets = await (await fetch(`http://127.0.0.1:${stack.ports.indexer}/v1/assets`)).json();
    assert.deepEqual(assets, { assets: [{ assetId: 40, total: 1 }] });
  });

  it("passes on the federation's published status once there is one", async () => {
    status = { entry: { feeBps: 50 } };
    const info = await (await fetch(`http://127.0.0.1:${stack.ports.relayer}/v1/info`)).json();
    assert.deepEqual(info.federation, status);
    status = null;
  });

  it("publishes gateway keys a client can pin, derived from the stored secret", async () => {
    const response = await fetch(`http://127.0.0.1:${stack.ports.gateway}${OHTTP_KEYS_PATH}`);
    assert.equal(response.headers.get("content-type"), OHTTP_KEYS_MEDIA_TYPE);
    const published = new Uint8Array(await response.arrayBuffer());
    assert.isTrue(samePublishedKeys(published, stack.publishedKeys!));
    assert.isTrue(
      samePublishedKeys(published, await serializeGatewayKeys([await deriveGatewayKeyConfig(SECRET)])),
      "the same secret file gives the same key after a restart"
    );
  });

  it("carries a stamped spend and an asset sync through the gateway, and nothing else", async () => {
    const body = JSON.stringify({ assetId: 40, fee: "5000", ciphertext: "stealth-wallet" });
    const spend = await client.fetch(
      new Request(`https://${RELAYER_TARGET_HOST}/v1/join-split`, {
        method: "POST",
        headers: { "content-type": "application/json", [POW_HEADER]: solvePow(body, POW) },
        body,
      })
    );
    assert.equal(spend.status, 200);
    assert.deepEqual(await spend.json(), { signature: "signature-join-split" });
    assert.deepEqual(spends.at(-1), JSON.parse(body));

    const leaves = await client.fetch(new Request(`https://${INDEXER_TARGET_HOST}/v1/asset-leaves?asset=40`));
    assert.equal(leaves.status, 200);
    assert.deepEqual(await leaves.json(), {
      assetId: 40,
      fromIndex: 0,
      total: 1,
      leaves: [{ index: 0, leaf: "aa", note: "bb", nullifier: "cc" }],
    });

    // The gateway is not an open proxy: only this deployment's two services.
    const elsewhere = await client.fetch(new Request("https://example.com/"));
    assert.equal(elsewhere.status, 403);
  });
});
