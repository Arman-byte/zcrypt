import { assert } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import { AnonymousRelayerApi, createAnonymousRelayerServer } from "../federation/relayer_server";
import { RelayerError as ServerRelayerError } from "../federation/relayer";
import { RelayerClient, RelayerError } from "../app/src/api/relayer";

function heldRelayer() {
  const pending: { resolve: (signature: string) => void; reject: (err: unknown) => void }[] = [];
  const api: AnonymousRelayerApi = {
    info: () => ({ programId: "program", relayer: "relayer", submission: null, fees: [] }),
    joinSplit: () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
    vaultOp: () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
  };
  return { api, pending };
}

describe("app relayer client: ticketed submissions", function () {
  this.timeout(30_000);
  const servers: http.Server[] = [];
  async function serve(api: AnonymousRelayerApi): Promise<string> {
    const server = createAnonymousRelayerServer(api, { ticketHoldMs: 50 });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  after(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
  });

  it("waits through a ticket for the signature, past a poll a proxy dropped", async () => {
    const { api, pending } = heldRelayer();
    const url = await serve(api);
    const seen: string[] = [];
    let dropped = false;
    const client = new RelayerClient(url, async (input, init) => {
      const target = String(input);
      seen.push(target.slice(url.length));
      // The first poll gets what Cloudflare gives when the origin is slow.
      if (target.endsWith("/v1/result") && !dropped) {
        dropped = true;
        return new Response("", { status: 524 });
      }
      return fetch(input, init);
    });

    const answer = client.vaultOp({} as any);
    setTimeout(() => pending[0].resolve("signature-after-window"), 4_000);
    assert.deepEqual(await answer, { signature: "signature-after-window" });
    assert.equal(seen[0], "/v1/vault-op?ticket=1");
    assert.isAtLeast(seen.filter((p) => p === "/v1/result").length, 2);
  });

  it("reports the relayer's refusal of a ticketed operation as final", async () => {
    const { api, pending } = heldRelayer();
    const url = await serve(api);
    const client = new RelayerClient(url);
    const answer = client.joinSplit({} as any);
    setTimeout(() => pending[0].reject(new ServerRelayerError(409, "nullifier already spent")), 200);
    try {
      await answer;
      assert.fail("a refused operation must not look sent");
    } catch (err) {
      assert.instanceOf(err, RelayerError);
      assert.equal((err as RelayerError).status, 409);
      assert.include((err as Error).message, "nullifier already spent");
    }
  });
});
