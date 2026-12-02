import { assert } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { DEFAULT_DEMO_FAUCET_LIMITS, DemoFaucet, DemoFaucetLimits, createDemoFaucetServer } from "../scripts/demo_faucet";
import { FakeOneClick } from "../scripts/fake_one_click";
import { zecInQuoteRequest } from "../scripts/one_click";

const zecMint = new PublicKey("A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS");
const TENTH = 10_000_000n;
const REFUND = "utest1ax6s80rje6a6ethd4dleul3lxx4uq0hm8c4nun548aphd4x74fsdz5cxzp86p78uugjlkht3s2dq32qsjt7nu52ayyqaqj99ggtjfhg9";

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (err) {
    assert.match((err as Error).message, pattern);
    return;
  }
  assert.fail(`expected a rejection matching ${pattern}`);
}

function setUp(limits: Partial<DemoFaucetLimits> = {}) {
  const oneClick = new FakeOneClick({ connection: {} as Connection, treasury: Keypair.generate(), zecMint, stepMs: 60_000 });
  const airdrops: string[] = [];
  const connection = {
    requestAirdrop: async (to: PublicKey) => (airdrops.push(to.toBase58()), "airdrop-signature"),
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
  const usdcSent: { to: string; units: bigint }[] = [];
  let usdcFails = false;
  const usdc = async (to: PublicKey, units: bigint) => {
    if (usdcFails) throw new Error("the float couldn't refill");
    usdcSent.push({ to: to.toBase58(), units });
    return "usdc-signature";
  };
  const faucet = new DemoFaucet({ oneClick, connection, zcashAddress: REFUND, usdc, limits: { ...DEFAULT_DEMO_FAUCET_LIMITS, ...limits } });
  const quote = async (amountOut = TENTH) =>
    (
      await oneClick.quote(
        zecInQuoteRequest({ amountOut, recipient: Keypair.generate().publicKey.toBase58(), refundTo: REFUND, deadline: new Date(Date.now() + 3_600_000) })
      )
    ).quote.depositAddress!;
  return { oneClick, faucet, quote, airdrops, usdcSent, failUsdc: (fails: boolean) => (usdcFails = fails) };
}

describe("the demo faucet", () => {
  it("sends a quoted deposit's ZEC once — a second click, at once or later, is refused", async () => {
    const { faucet, quote } = setUp();
    const address = await quote();
    const [first, second] = await Promise.allSettled([faucet.sendTestZec("a", address, false), faucet.sendTestZec("a", address, false)]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "rejected");
    await rejects(faucet.sendTestZec("a", address, false), /isn't a deposit address waiting/);
    // Only the send that went out counts against the tester.
    assert.equal((await faucet.info("a")).sendsLeft, DEFAULT_DEMO_FAUCET_LIMITS.sendsPerTester - 1);
  });

  it("pays only what the stand-in quoted, up to the smallest note's size", async () => {
    const { faucet, quote } = setUp();
    await rejects(faucet.sendTestZec("a", "tmNotAQuote", false), /isn't a deposit address waiting/);
    await rejects(faucet.sendTestZec("a", await quote(5n * TENTH), false), /smallest note size/);
    assert.equal((await faucet.info("a")).sendsLeft, DEFAULT_DEMO_FAUCET_LIMITS.sendsPerTester, "refusals cost nothing");
  });

  it("limits each tester", async () => {
    const { faucet, quote } = setUp({ sendsPerTester: 2 });
    await faucet.sendTestZec("a", await quote(), false);
    await faucet.sendTestZec("a", await quote(), true);
    await rejects(faucet.sendTestZec("a", await quote(), false), /one person a day/);
    await faucet.sendTestZec("b", await quote(), false);
  });

  it("limits the day as a whole", async () => {
    // A 0.1 ZEC deposit is 0.1003… with NEAR's fee, so 0.0597 is left of 0.16.
    const { faucet, quote } = setUp({ dailyBudgetZat: 16_000_000n });
    await faucet.sendTestZec("a", await quote(), false);
    await rejects(faucet.sendTestZec("b", await quote(), false), /all the test ZEC it can today/);
    assert.equal((await faucet.info("b")).sendsLeft, DEFAULT_DEMO_FAUCET_LIMITS.sendsPerTester, "refused by the budget, not counted");
    await faucet.sendTestZec("b", await quote(), true);
  });

  it("says plainly when its Zcash wallet can't pay, before trying and when Zallet refuses", async () => {
    const { oneClick, faucet, quote } = setUp();
    let spendable: bigint | null = 5_000_000n;
    (oneClick as any).payerSpendableZat = async () => spendable;
    assert.equal((await faucet.info("a")).canSendZat, "4950000", "less the send's fee");
    await rejects(faucet.sendTestZec("a", await quote(), false), /out of test ZEC right now/);
    // Enough by its count, but Zallet disagrees — notes not yet confirmed.
    spendable = null;
    (oneClick as any).pay = async () => Promise.reject(new Error("Zallet z_sendmany failed: Failed to propose transaction: Insufficient balance (have 0, need 10048332)"));
    await rejects(faucet.sendTestZec("a", await quote(), false), /out of test ZEC right now/);
    const info = await faucet.info("a");
    assert.equal(info.sendsLeft, DEFAULT_DEMO_FAUCET_LIMITS.sendsPerTester, "neither cost the tester a send");
    assert.equal(info.budgetLeftZat, DEFAULT_DEMO_FAUCET_LIMITS.dailyBudgetZat.toString());
  });

  it("gives a Solana address test SOL, so many times a day", async () => {
    const { faucet, airdrops } = setUp({ solRequestsPerTester: 1 });
    await rejects(faucet.sendSol("a", "not-an-address"), /not a Solana address/);
    const wallet = Keypair.generate().publicKey.toBase58();
    await faucet.sendSol("a", wallet);
    await rejects(faucet.sendSol("a", wallet), /one person a day/);
    assert.deepEqual(airdrops, [wallet]);
    assert.equal((await faucet.info("a")).solRequestsLeft, 0);
  });

  it("gives a Solana address test USDC, so many times a day, and a failed send costs nothing", async () => {
    const { faucet, usdcSent, failUsdc } = setUp({ usdcRequestsPerTester: 1 });
    await rejects(faucet.sendUsdc("a", "not-an-address"), /not a Solana address/);
    const wallet = Keypair.generate().publicKey.toBase58();
    failUsdc(true);
    await rejects(faucet.sendUsdc("a", wallet), /couldn't refill/);
    failUsdc(false);
    await faucet.sendUsdc("a", wallet);
    await rejects(faucet.sendUsdc("a", wallet), /one person a day/);
    assert.deepEqual(usdcSent, [{ to: wallet, units: DEFAULT_DEMO_FAUCET_LIMITS.usdcPerRequest }]);
    const info = await faucet.info("a");
    assert.equal(info.usdcRequestsLeft, 0);
    assert.equal(info.usdcPerRequest, DEFAULT_DEMO_FAUCET_LIMITS.usdcPerRequest.toString());
  });

  it("says it has no USDC when the playground keeps no float", async () => {
    const { oneClick } = setUp();
    const faucet = new DemoFaucet({ oneClick, connection: {} as Connection, zcashAddress: null });
    assert.isNull((await faucet.info("a")).usdcPerRequest);
    await rejects(faucet.sendUsdc("a", Keypair.generate().publicKey.toBase58()), /no test USDC/);
  });

  describe("over HTTP", () => {
    const servers: http.Server[] = [];
    after(async () => {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    });
    async function serve(faucet: DemoFaucet, trustProxy = false): Promise<string> {
      const server = createDemoFaucetServer(faucet, { trustProxy });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    const sol = (url: string, forwardedFor?: string) =>
      fetch(`${url}/demo/sol`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}) },
        body: JSON.stringify({ address: Keypair.generate().publicKey.toBase58() }),
      });

    it("answers info, and refuses with the reason", async () => {
      const { faucet } = setUp();
      const url = await serve(faucet);
      const info = await (await fetch(`${url}/demo/info`)).json();
      assert.equal(info.zcashAddress, REFUND);
      const refused = await fetch(`${url}/demo/send-test-zec`, { method: "POST", body: JSON.stringify({ depositAddress: "tmNope" }) });
      assert.equal(refused.status, 409);
      assert.match((await refused.json()).message, /isn't a deposit address/);
      assert.equal((await fetch(`${url}/v0/quote`, { method: "POST", body: "{}" })).status, 404, "nothing of 1Click's own API");
    });

    it("tells testers apart by the proxy's address only when told to trust it", async () => {
      const direct = await serve(setUp({ solRequestsPerTester: 1 }).faucet);
      assert.equal((await sol(direct, "1.1.1.1")).status, 200);
      assert.equal((await sol(direct, "2.2.2.2")).status, 429, "a client's own X-Forwarded-For is ignored");
      const proxied = await serve(setUp({ solRequestsPerTester: 1 }).faucet, true);
      assert.equal((await sol(proxied, "spoofed, 1.1.1.1")).status, 200);
      assert.equal((await sol(proxied, "spoofed, 2.2.2.2")).status, 200, "the proxy's own entry, the last one, is the tester");
      assert.equal((await sol(proxied, "2.2.2.2")).status, 429);
    });

    it("keeps Zallet's and the validator's errors to the operator's log", async () => {
      const logged: string[] = [];
      const oneClick = new FakeOneClick({ connection: {} as Connection, treasury: Keypair.generate(), zecMint });
      const connection = { requestAirdrop: async () => Promise.reject(new Error("rpc at 10.0.0.5 refused")) } as unknown as Connection;
      const url = await serve(new DemoFaucet({ oneClick, connection, zcashAddress: null, log: (line) => logged.push(line) }));
      const response = await sol(url);
      assert.equal(response.status, 502);
      assert.notInclude(JSON.stringify(await response.json()), "10.0.0.5");
      assert.match(logged.join("\n"), /10\.0\.0\.5/);
    });
  });
});
