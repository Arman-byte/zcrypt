import { assert } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import { AnonymousRelayerApi, createAnonymousRelayerServer } from "../federation/relayer_server";
import { RelayerError } from "../federation/relayer";
import { POW_HEADER, solvePow } from "../federation/request_pow";

function send(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }>((resolve, reject) => {
    const request = http.request(url, { method: options.method ?? "GET", headers: options.headers }, (response) => {
      let raw = "";
      response.on("data", (chunk) => (raw += chunk));
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: raw ? JSON.parse(raw) : undefined }));
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

function fakeRelayer() {
  const calls: { method: string; body: any }[] = [];
  const record = (method: string, result: string) => async (body: any) => {
    calls.push({ method, body });
    return result;
  };
  const api: AnonymousRelayerApi = {
    info: () => ({ programId: "program", relayer: "relayer", submission: null, fees: [] }),
    joinSplit: record("joinSplit", "signature-join-split"),
    vaultOp: record("vaultOp", "signature-vault-op"),
  };
  return { api, calls };
}

describe("relayer HTTP server", () => {
  const servers: http.Server[] = [];
  async function serve(server: http.Server): Promise<string> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  after(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
  });

  it("refuses credentials and cookies before doing any work", async () => {
    const { api, calls } = fakeRelayer();
    const url = await serve(createAnonymousRelayerServer(api));
    for (const identifying of [{ Authorization: "Bearer session" }, { Cookie: "session=abc" }]) {
      const spend = await send(`${url}/v1/join-split`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...identifying },
        body: "{}",
      });
      assert.equal(spend.status, 400);
      assert.include(spend.body.error, "anonymous");
      assert.equal((await send(`${url}/v1/info`, { headers: identifying })).status, 400);
    }
    assert.isEmpty(calls, "a request carrying anything identifying never reaches the relayer");
  });

  it("publishes its proof-of-work policy, never invites a session, and is never cached", async () => {
    const { api } = fakeRelayer();
    const pow = { difficultyBits: 8, bucketSeconds: 60 };
    const url = await serve(createAnonymousRelayerServer(api, { pow, allowedOrigin: "https://app.example" }));
    const info = await send(`${url}/v1/info`);

    assert.deepEqual(info.body, { programId: "program", relayer: "relayer", submission: null, fees: [], pow });
    assert.equal(info.headers["cache-control"], "no-store");
    assert.equal(info.headers["referrer-policy"], "no-referrer");
    const allowedHeaders = String(info.headers["access-control-allow-headers"]).toLowerCase();
    assert.include(allowedHeaders, POW_HEADER);
    assert.notInclude(allowedHeaders, "authorization", "browsers must never be invited to send a session here");
    assert.isUndefined(info.headers["access-control-allow-credentials"]);
  });

  it("carries the federation's published status in /v1/info, and null when there is none to trust", async () => {
    const { api } = fakeRelayer();
    let status: unknown = { entry: { feeBps: 50 } };
    const url = await serve(createAnonymousRelayerServer(api, { federationStatus: () => status }));

    assert.deepEqual((await send(`${url}/v1/info`)).body, {
      programId: "program",
      relayer: "relayer",
      submission: null,
      fees: [],
      pow: null,
      federation: { entry: { feeBps: 50 } },
    });
    status = null;
    assert.isNull((await send(`${url}/v1/info`)).body.federation, "missing or stale: the app must not show deposit amounts");
  });

  it("requires a proof-of-work stamp bound to the exact request body", async () => {
    const { api, calls } = fakeRelayer();
    // 16 bits, so a stamp for a different body passes by accident only 1 time in 65,536.
    const pow = { difficultyBits: 16, bucketSeconds: 60 };
    const url = await serve(createAnonymousRelayerServer(api, { pow }));
    const body = JSON.stringify({ assetId: 40, fee: "5000" });
    const post = (headers: Record<string, string>) =>
      send(`${url}/v1/join-split`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

    assert.equal((await post({})).status, 428);
    assert.equal((await post({ [POW_HEADER]: solvePow(JSON.stringify({ assetId: 41 }), pow) })).status, 428, "a stamp for another body pays for nothing");
    assert.equal((await post({ [POW_HEADER]: solvePow(body, pow, Date.now() - 10 * 60_000) })).status, 428, "stale stamps expire");
    assert.isEmpty(calls, "nothing reached the relayer without a valid stamp");

    const paid = await post({ [POW_HEADER]: solvePow(body, pow) });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.deepEqual(calls, [{ method: "joinSplit", body: JSON.parse(body) }]);
  });

  it("has one spend route, /v1/join-split, plus /v1/vault-op, and none of the removed tier, per-action, approval or sign-in routes", async () => {
    const { api, calls } = fakeRelayer();
    const url = await serve(createAnonymousRelayerServer(api));
    const post = (route: string) => send(`${url}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });

    assert.deepEqual((await post("/v1/join-split")).body, { signature: "signature-join-split" });
    assert.deepEqual((await post("/v1/vault-op")).body, { signature: "signature-vault-op" });
    for (const removed of ["/v1/op", "/v1/withdraw/sol", "/v1/withdraw/spl", "/v1/exit/zcash", "/v1/deposit/approve", "/v1/approval/issue"]) {
      assert.equal((await post(removed)).status, 404, `${removed} no longer exists`);
    }
    assert.deepEqual(calls.map((c) => c.method), ["joinSplit", "vaultOp"]);
  });

  describe("ticketed submissions (?ticket=1)", () => {
    function heldRelayer() {
      const pending: { resolve: (signature: string) => void; reject: (err: unknown) => void }[] = [];
      const api: AnonymousRelayerApi = {
        info: () => ({ programId: "program", relayer: "relayer", submission: null, fees: [] }),
        joinSplit: () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
        vaultOp: () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
      };
      return { api, pending };
    }
    const json = { "Content-Type": "application/json" };
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    };

    it("answers a quick submission in full on the first request, as without a ticket", async () => {
      const { api } = fakeRelayer();
      const url = await serve(createAnonymousRelayerServer(api));
      const answer = await send(`${url}/v1/vault-op?ticket=1`, { method: "POST", headers: json, body: "{}" });
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, { signature: "signature-vault-op" });
    });

    it("hands back a ticket for a submission still waiting, and the signature once it's sent", async () => {
      const { api, pending } = heldRelayer();
      const url = await serve(createAnonymousRelayerServer(api, { ticketHoldMs: 50 }));
      const queued = await send(`${url}/v1/vault-op?ticket=1`, { method: "POST", headers: json, body: "{}" });
      assert.equal(queued.status, 202);
      assert.isString(queued.body.ticket);
      assert.isAtLeast(queued.body.ticket.length, 22, "128 random bits");

      const collect = () => send(`${url}/v1/result`, { method: "POST", headers: json, body: JSON.stringify({ ticket: queued.body.ticket }) });
      assert.deepEqual((await collect()).body, { pending: true });
      pending[0].resolve("signature-late");
      await new Promise((r) => setTimeout(r, 20));
      const done = await collect();
      assert.equal(done.status, 200);
      assert.deepEqual(done.body, { signature: "signature-late" });
      assert.deepEqual((await collect()).body, { signature: "signature-late" }, "a lost answer can be asked for again");
    });

    it("gives a refused submission's error, with its status, through the ticket", async () => {
      const { api, pending } = heldRelayer();
      const url = await serve(createAnonymousRelayerServer(api, { ticketHoldMs: 50 }));
      const queued = await send(`${url}/v1/join-split?ticket=1`, { method: "POST", headers: json, body: "{}" });
      assert.equal(queued.status, 202);
      pending[0].reject(new RelayerError(409, "nullifier already spent"));
      await new Promise((r) => setTimeout(r, 20));
      const done = await send(`${url}/v1/result`, { method: "POST", headers: json, body: JSON.stringify({ ticket: queued.body.ticket }) });
      assert.equal(done.status, 409);
      assert.deepEqual(done.body, { error: "nullifier already spent" });
    });

    it("doesn't know tickets it never issued, and needs no proof of work to be asked", async () => {
      const { api } = fakeRelayer();
      const url = await serve(createAnonymousRelayerServer(api, { pow: { difficultyBits: 16, bucketSeconds: 60 } }));
      const unknown = await send(`${url}/v1/result`, { method: "POST", headers: json, body: JSON.stringify({ ticket: "made-up" }) });
      assert.equal(unknown.status, 404);
      assert.equal((await send(`${url}/v1/join-split?ticket=1`, { method: "POST", headers: json, body: "{}" })).status, 428, "submitting still costs a stamp");
    });

    it("keeps holding the full wait for a client that didn't ask for a ticket", async () => {
      const { api, pending } = heldRelayer();
      const url = await serve(createAnonymousRelayerServer(api, { ticketHoldMs: 10 }));
      const answer = send(`${url}/v1/join-split`, { method: "POST", headers: json, body: "{}" });
      await until(() => pending.length > 0);
      await new Promise((r) => setTimeout(r, 50));
      pending[0].resolve("signature-waited");
      const done = await answer;
      assert.equal(done.status, 200);
      assert.deepEqual(done.body, { signature: "signature-waited" });
    });
  });
});
