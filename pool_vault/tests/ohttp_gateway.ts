// Oblivious HTTP in front of the anonymous relayer.

import { assert } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import {
  OHTTP_GATEWAY_PATH,
  OHTTP_KEYS_MEDIA_TYPE,
  OHTTP_KEYS_PATH,
  createDevRelay,
  createOhttpGateway,
  deriveGatewayKeyConfig,
  serializeGatewayKeys,
} from "../federation/ohttp_gateway";
import { AnonymousRelayerApi, createAnonymousRelayerServer } from "../federation/relayer_server";
import { POW_HEADER, solvePow } from "../federation/request_pow";
import { importEsm } from "../scripts/esm_import";
import { ObliviousHttpClient, samePublishedKeys } from "../scripts/oblivious_fetch";

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const toHex = (data: Uint8Array) => Buffer.from(data).toString("hex");

/// RFC 9458 Appendix A, transcribed from the RFC.
const RFC9458 = {
  keyConfig: "01002031e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e79815500080001000100010003",
  privateKey: "3c168975674b2fa8e465970b79c8dcf09f1c741626480bd4c6162fc5b6a98e1a",
  publicKey: "31e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e798155",
  request: "00034745540568747470730b6578616d706c652e636f6d012f",
  encapsulatedRequest:
    "010020000100014b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad19dec96c208b4726374e469135906992e1268c594d2a10c695d858c40a026e7965e7d86b83dd440b2c0185204b4d63525",
};

const POW = { difficultyBits: 8, bucketSeconds: 60 };
const keysFor = async (fill: number) => serializeGatewayKeys([await deriveGatewayKeyConfig(new Uint8Array(32).fill(fill))]);

describe("Oblivious HTTP gateway", function () {
  this.timeout(30_000);

  it("the pinned OHTTP library matches RFC 9458 Appendix A", async () => {
    // Round trips can't catch a key-schedule mistake — both ends would share it.
    const hpke = await importEsm<typeof import("hpke")>("hpke");
    const { KeyConfig, OHTTPServer } = await importEsm<typeof import("ohttp-ts")>("ohttp-ts");
    const suites = [
      new hpke.CipherSuite(hpke.KEM_DHKEM_X25519_HKDF_SHA256, hpke.KDF_HKDF_SHA256, hpke.AEAD_AES_128_GCM),
      new hpke.CipherSuite(hpke.KEM_DHKEM_X25519_HKDF_SHA256, hpke.KDF_HKDF_SHA256, hpke.AEAD_ChaCha20Poly1305),
    ];
    const keyConfig = await KeyConfig.import(suites, 1, bytes(RFC9458.publicKey), bytes(RFC9458.privateKey));
    assert.equal(toHex(KeyConfig.serialize(keyConfig)), RFC9458.keyConfig);
    const { request } = await new OHTTPServer([keyConfig]).decapsulate(bytes(RFC9458.encapsulatedRequest));
    assert.equal(toHex(request), RFC9458.request);
  });

  describe("through a relay to the anonymous relayer", () => {
    const servers: http.Server[] = [];
    const relayedBodies: { body: Buffer; contentType: string }[] = [];
    const captured: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
    const spends: any[] = [];
    let gatewayUrl: string;
    let relayUrl: string;
    let pinnedKeys: Uint8Array;
    let client: ObliviousHttpClient;

    async function serve(server: http.Server): Promise<string> {
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    before(async () => {
      const relayer: AnonymousRelayerApi = {
        info: () => ({ programId: "program", relayer: "relayer", submission: null, fees: [] }),
        joinSplit: async (body) => {
          spends.push(body);
          return "signature-join-split";
        },
        vaultOp: async () => "signature-vault-op",
      };
      const anonymousUrl = await serve(createAnonymousRelayerServer(relayer, { pow: POW }));

      // Records exactly what a target receives, headers included.
      const captureUrl = await serve(
        http.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            captured.push({ method: request.method!, url: request.url!, headers: request.headers, body });
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ ok: true }));
          });
        })
      );

      gatewayUrl = await serve(
        await createOhttpGateway({
          keyConfig: await deriveGatewayKeyConfig(new Uint8Array(32).fill(7)),
          targets: { "relayer.anonymous": anonymousUrl, "capture.internal": captureUrl },
        })
      );
      relayUrl = await serve(
        createDevRelay(`${gatewayUrl}${OHTTP_GATEWAY_PATH}`, { onForward: (body, contentType) => relayedBodies.push({ body, contentType }) })
      );

      const keys = await fetch(`${gatewayUrl}${OHTTP_KEYS_PATH}`);
      assert.equal(keys.headers.get("content-type"), OHTTP_KEYS_MEDIA_TYPE);
      pinnedKeys = new Uint8Array(await keys.arrayBuffer());
      client = await ObliviousHttpClient.create(pinnedKeys, relayUrl);
    });

    after(async () => {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    });

    it("publishes one key configuration that stays the same for the same secret", async () => {
      const again = new Uint8Array(await (await fetch(`${gatewayUrl}${OHTTP_KEYS_PATH}`)).arrayBuffer());
      assert.isTrue(samePublishedKeys(pinnedKeys, again));
      assert.isTrue(samePublishedKeys(pinnedKeys, await keysFor(7)), "a restart must not change the key clients pinned");
      assert.isFalse(samePublishedKeys(pinnedKeys, await keysFor(8)));
    });

    it("delivers a stamped spend to the anonymous relayer and decrypts its answer", async () => {
      const body = JSON.stringify({ assetId: 40, fee: "5000", ciphertext: "stealth-wallet-address" });
      const response = await client.fetch(
        new Request("https://relayer.anonymous/v1/join-split", {
          method: "POST",
          headers: { "content-type": "application/json", [POW_HEADER]: solvePow(body, POW) },
          body,
        })
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { signature: "signature-join-split" });
      assert.deepEqual(spends.at(-1), JSON.parse(body));

      // The proof-of-work check still applies behind the gateway.
      const unstamped = await client.fetch(
        new Request("https://relayer.anonymous/v1/join-split", { method: "POST", headers: { "content-type": "application/json" }, body })
      );
      assert.equal(unstamped.status, 428);
    });

    it("shows the relay only ciphertext", async () => {
      assert.isNotEmpty(relayedBodies);
      for (const { body, contentType } of relayedBodies) {
        assert.equal(contentType, "message/ohttp-req");
        const text = body.toString("latin1");
        for (const secret of ["v1/join-split", "stealth-wallet-address", "relayer.anonymous", "assetId"]) {
          assert.notInclude(text, secret, "the relay must not be able to read the request");
        }
      }
    });

    it("passes a target only the headers it needs", async () => {
      const response = await client.fetch(
        new Request("https://capture.internal/probe?x=1", {
          method: "POST",
          headers: { "content-type": "application/json", [POW_HEADER]: "1.2", "x-client-trace": "abc", "user-agent": "client-browser/1.0" },
          body: "{}",
        })
      );
      assert.equal(response.status, 200);
      const seen = captured.at(-1)!;
      assert.equal(seen.url, "/probe?x=1");
      assert.equal(seen.headers["content-type"], "application/json");
      assert.equal(seen.headers[POW_HEADER], "1.2");
      assert.isUndefined(seen.headers["x-client-trace"], "arbitrary client headers are dropped");
      assert.notEqual(seen.headers["user-agent"], "client-browser/1.0", "the client's user agent never reaches the target");
      for (const forwarding of ["x-forwarded-for", "forwarded", "via", "x-real-ip"]) {
        assert.isUndefined(seen.headers[forwarding], `the gateway adds no ${forwarding} header`);
      }
    });

    it("refuses credentials and unlisted targets inside the encryption, forwarding nothing", async () => {
      const before = captured.length;
      const withSession = await client.fetch(
        new Request("https://capture.internal/probe", { method: "POST", headers: { authorization: "Bearer session-token" }, body: "{}" })
      );
      assert.equal(withSession.status, 400);
      assert.include((await withSession.json()).error, "credentials");

      const elsewhere = await client.fetch(new Request("https://example.com/", { method: "GET" }));
      assert.equal(elsewhere.status, 403, "the gateway is not an open proxy");
      assert.equal(captured.length, before);
    });

    it("rejects a request encrypted to any other key, and garbage", async () => {
      const before = captured.length + spends.length;
      let message = "";
      await (await ObliviousHttpClient.create(await keysFor(9), relayUrl))
        .fetch(new Request("https://capture.internal/probe", { method: "GET" }))
        .catch((err) => (message = String(err)));
      assert.include(message, "HTTP 400");

      const garbage = await fetch(`${gatewayUrl}${OHTTP_GATEWAY_PATH}`, {
        method: "POST",
        headers: { "content-type": "message/ohttp-req" },
        body: new Uint8Array(80).fill(1),
      });
      assert.equal(garbage.status, 400);
      assert.equal(captured.length + spends.length, before, "nothing undecryptable is forwarded");
    });
  });
});
