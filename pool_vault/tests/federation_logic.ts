// Unit tests for the federation's off-chain pieces.

import * as http from "http";
import { withPayoutOpening } from "./payout_fixture";
import { POOL_FEE_GRACE_SECS, amountBeforeFee, poolDepositFee, poolWithdrawalFee, withdrawFeeBpsAt } from "../scripts/pool_fees";
import { AddressInfo } from "net";
import { assert } from "chai";
import { STOCK_TOPUP_MEMO, encodeAssetDepositMemo, memoRefundAddress, parseAssetDepositMemo } from "../federation/memo";
import {
  ASSETS,
  PricedExit,
  UnsettledJoinSplitOp,
  MAX_SETTLEMENT_OPS,
  planExitPayouts,
  planJoinSplitSettlement,
  splitSwapProceeds,
} from "../federation/planner";
import { FeePolicy, entryFeesFor, exitFeeFor, feeLevel, validateFeePolicy } from "../federation/fees";
import { freeStock, zcashBalance } from "../federation/stock";
import { FederationState } from "../federation/state";
import { ZalletClient, ZalletOperationFailedError, decodeTextMemo, readableMemoHex } from "../federation/zallet";

type Recorded = { method: string; url: string; headers: http.IncomingHttpHeaders; body: any };

async function fakeServer(respond: (request: Recorded) => unknown) {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const recorded = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      requests.push(recorded);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(respond(recorded)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

/// Realistic length for an Orchard-only unified address.
const REFUND = "u1" + "q".repeat(104);

describe("federation: deposit memos", () => {
  it("finds the refund address in a pool memo even when the rest of it is invalid", () => {
    assert.equal(memoRefundAddress(`zpool2:300:not-an-address:${REFUND}`), REFUND);
    assert.equal(memoRefundAddress(`zpool2:3:${"00".repeat(64)}:${REFUND}`), REFUND);
    assert.equal(memoRefundAddress(`zpool1:7:anything:${REFUND}`), REFUND, "an old-format memo still gets its refund");
    assert.isNull(memoRefundAddress(`zpool2:3:${"00".repeat(64)}`));
    assert.isNull(memoRefundAddress("hello"));
    assert.isNull(memoRefundAddress(null));
  });

  it("keeps the operator's stock top-up memo distinct from any deposit", () => {
    assert.equal(STOCK_TOPUP_MEMO, "zpool1:stock");
    assert.isNull(parseAssetDepositMemo(STOCK_TOPUP_MEMO));
    assert.isNull(memoRefundAddress(STOCK_TOPUP_MEMO));
  });

  it("decodes ZIP 302 text memos and ignores non-text ones", () => {
    const text = Buffer.concat([Buffer.from("zpool2:3:ab"), Buffer.alloc(501)]).toString("hex");
    assert.equal(decodeTextMemo(text), "zpool2:3:ab");
    assert.isNull(decodeTextMemo("f6" + "00".repeat(511)));
    assert.isNull(decodeTextMemo(undefined));

    assert.equal(readableMemoHex(text), text);
    assert.isNull(readableMemoHex("TODO: Always enhance every note"), "Zallet's placeholder for a memo it hasn't stored");
    assert.isNull(readableMemoHex(undefined));
    assert.isNull(readableMemoHex(text.slice(2)), "not 512 bytes");
  });
});

describe("federation: direction-based fees", () => {
  const policy: FeePolicy = {
    baseFeeBps: 50,
    maxAdjustBps: 75,
    stepBps: 25,
    minFeeBps: -25,
    targetSolanaShare: 0.5,
    graceMs: 600_000,
  };

  it("charges the base fee both ways while the stocks are balanced, and ignores small drifts", () => {
    assert.deepEqual(feeLevel(50n, 50n, policy), { entryBps: 50, exitBps: 50 });
    assert.deepEqual(feeLevel(45n, 55n, policy), { entryBps: 50, exitBps: 50 });
    assert.deepEqual(feeLevel(0n, 0n, policy), { entryBps: 50, exitBps: 50 }, "no stock anywhere counts as balanced");
    assert.deepEqual(feeLevel(25n, 75n, { ...policy, targetSolanaShare: 0.25 }), { entryBps: 50, exitBps: 50 });
  });

  it("raises the fee that drains the scarce side and lowers the one that refills it, down to a rebate", () => {
    assert.deepEqual(feeLevel(40n, 60n, policy), { entryBps: 75, exitBps: 25 });
    assert.deepEqual(feeLevel(0n, 100n, policy), { entryBps: 125, exitBps: -25 });
    assert.deepEqual(feeLevel(100n, 0n, policy), { entryBps: -25, exitBps: 125 });
    assert.deepEqual(feeLevel(0n, 100n, { ...policy, minFeeBps: 0 }), { entryBps: 125, exitBps: 0 }, "no rebates below the floor");
  });

  it("refuses a policy that could take or rebate the whole amount", () => {
    assert.doesNotThrow(() => validateFeePolicy(policy));
    assert.throws(() => validateFeePolicy({ ...policy, baseFeeBps: 9_950, maxAdjustBps: 50 }), /below 10000/);
    assert.throws(() => validateFeePolicy({ ...policy, minFeeBps: -10_000 }), /above -10000/);
    assert.throws(() => validateFeePolicy({ ...policy, stepBps: 0 }), /positive/);
    assert.throws(() => validateFeePolicy({ ...policy, targetSolanaShare: 1 }), /between 0 and 1/);
    assert.throws(() => validateFeePolicy({ ...policy, baseFeeBps: 12.5 }), /whole number/);
  });

  const history = [
    { fromMs: 0, entryBps: 50, exitBps: 50 },
    { fromMs: 1_000_000, entryBps: 75, exitBps: 25 },
    { fromMs: 5_000_000, entryBps: 100, exitBps: 0 },
  ];

  it("honors a superseded entry fee for deposits first seen within the grace period only", () => {
    assert.deepEqual(entryFeesFor(history, 1_200_000, 600_000), [50, 75]);
    assert.deepEqual(entryFeesFor(history, 3_000_000, 600_000), [75]);
    assert.deepEqual(entryFeesFor(history, 5_000_000, 600_000), [75, 100]);
    assert.deepEqual(entryFeesFor(history.slice(1), 100_000, 600_000), [75], "before the history starts, its oldest level applies");
  });

  it("charges an exit the lowest fee in effect from its request until now", () => {
    assert.equal(exitFeeFor(history, 2_000_000, 6_000_000, 600_000), 0, "a fee that fell while it waited");
    assert.equal(exitFeeFor(history, 500_000, 900_000, 600_000), 50);
    assert.equal(exitFeeFor(history, 1_300_000, 1_400_000, 600_000), 25);
  });

  it("records a level only when it changes, and prunes levels that ended before the retention window", () => {
    const state = new FederationState();
    assert.isTrue(state.recordFeeLevel({ entryBps: 50, exitBps: 50 }, 0, 10_000));
    assert.isFalse(state.recordFeeLevel({ entryBps: 50, exitBps: 50 }, 1_000, 10_000));
    assert.isTrue(state.recordFeeLevel({ entryBps: 75, exitBps: 25 }, 2_000, 10_000));
    assert.isTrue(state.recordFeeLevel({ entryBps: 100, exitBps: 0 }, 20_000, 10_000));
    assert.deepEqual(
      state.feeLevels().map((level) => level.fromMs),
      [2_000, 20_000],
      "the level in effect when the window opened is kept"
    );
  });
});

describe("federation: stock", () => {
  it("counts change as spendable after 3 confirmations and received notes after 10, as Zallet does", () => {
    const balance = zcashBalance([
      { valueZat: 100n, confirmations: 3, walletInternal: true },
      { valueZat: 20n, confirmations: 2, walletInternal: true },
      { valueZat: 5n, confirmations: 9, walletInternal: false },
      { valueZat: 1n, confirmations: 10, walletInternal: false },
    ]);
    assert.deepEqual(balance, { totalZat: 126n, spendableZat: 101n });
  });

  it("keeps what users are owed out of the free stock, and never counts more than can be spent now", () => {
    const zcash = { totalZat: 1_000n, spendableZat: 900n };
    const settled = { zcashUnminedChangeZat: 0n };
    assert.deepEqual(freeStock({ solanaZecZat: 500n, zcash, owedOnSolanaZat: 200n, owedOnZcashZat: 300n, ...settled }), {
      solanaZat: 300n,
      zcashZat: 700n,
      zcashUnownedZat: 700n,
    });
    assert.deepEqual(
      freeStock({ solanaZecZat: 500n, zcash: { totalZat: 1_000n, spendableZat: 400n }, owedOnSolanaZat: 0n, owedOnZcashZat: 300n, ...settled }),
      { solanaZat: 500n, zcashZat: 400n, zcashUnownedZat: 700n }
    );
    assert.deepEqual(freeStock({ solanaZecZat: 100n, zcash, owedOnSolanaZat: 200n, owedOnZcashZat: 1_300n, ...settled }), {
      solanaZat: 0n,
      zcashZat: 0n,
      zcashUnownedZat: 0n,
    });
  });

  it("counts the change of a send still being mined as stock no one is owed, but not as spendable", () => {
    const position = {
      solanaZecZat: 0n,
      zcash: { totalZat: 600n, spendableZat: 600n },
      owedOnSolanaZat: 0n,
      owedOnZcashZat: 100n,
      zcashUnminedChangeZat: 290n,
    };
    assert.deepEqual(freeStock(position), { solanaZat: 0n, zcashZat: 500n, zcashUnownedZat: 790n });
    assert.equal(freeStock({ ...position, owedOnZcashZat: 2_000n }).zcashUnownedZat, 0n);
  });
});

describe("federation: exit payouts", () => {
  const NOW = 1_800_000_000;
  const exit = (overrides: Partial<PricedExit>): PricedExit => ({
    id: "exit",
    asset: ASSETS.ZEC,
    amount: 100_000_000n,
    zecValueZat: 100_000_000n,
    zcashAddress: "u1user",
    requestedAt: NOW - 60,
    ...overrides,
  });
  const flat = () => 50;

  it("pays the oldest exits first, whatever they sent, after each one's fee or rebate", () => {
    const plan = planExitPayouts(
      [
        exit({ id: "young-sol", asset: ASSETS.SOL, amount: 9_500_000n, zecValueZat: 50_000_000n, requestedAt: NOW - 10 }),
        exit({ id: "old-zec", requestedAt: NOW - 100 }),
      ],
      { nowSeconds: NOW, exitFeeBps: (e) => (e.id === "old-zec" ? 50 : -25) }
    );
    assert.deepEqual(plan.batch!.payouts, [
      { id: "old-zec", payoutZat: 99_500_000n, feeBps: 50 },
      { id: "young-sol", payoutZat: 50_125_000n, feeBps: -25 },
    ]);
    assert.equal(plan.batch!.totalZat, 149_625_000n);
    assert.isFalse(plan.batch!.belowAnonymityFloor);
  });

  it("holds exits below the anonymity floor, and pays them once the oldest times out, flagged", () => {
    const options = { nowSeconds: NOW, exitFeeBps: flat, minExitBatchSize: 3, maxExitHoldSeconds: 86_400 };
    const held = planExitPayouts([exit({ id: "lonely", requestedAt: NOW - 600 })], options);
    assert.isNull(held.batch);
    assert.deepEqual(held.held, { exitCount: 1, needed: 2, oldestWaitSeconds: 600 });

    const due = planExitPayouts([exit({ id: "young", requestedAt: NOW - 10 }), exit({ id: "waited", requestedAt: NOW - 86_400 })], options);
    assert.deepEqual(due.batch!.payouts.map((p) => p.id), ["waited", "young"]);
    assert.isTrue(due.batch!.belowAnonymityFloor);
  });

  it("pays only what the Zcash stock covers, strictly oldest first, and never ships undersized for lack of stock", () => {
    const exits = [
      exit({ id: "a", requestedAt: NOW - 300 }),
      exit({ id: "b", zecValueZat: 10_000_000n, requestedAt: NOW - 200 }),
      exit({ id: "c", requestedAt: NOW - 100 }),
    ];
    const partial = planExitPayouts(exits, { nowSeconds: NOW, exitFeeBps: flat, zcashStockZat: 150_000_000n });
    assert.deepEqual(partial.batch!.payouts.map((p) => p.id), ["a", "b"]);
    assert.equal(partial.waitingForStock, 1);

    const blocked = planExitPayouts([exit({ id: "big", requestedAt: NOW - 300 }), exit({ id: "small", zecValueZat: 1_000n })], {
      nowSeconds: NOW,
      exitFeeBps: flat,
      zcashStockZat: 50_000_000n,
    });
    assert.isNull(blocked.batch, "a younger exit never jumps the queue");
    assert.equal(blocked.waitingForStock, 2);

    const floored = planExitPayouts(exits, { nowSeconds: NOW, exitFeeBps: flat, minExitBatchSize: 3, zcashStockZat: 150_000_000n });
    assert.isNull(floored.batch);
    assert.isNull(floored.held, "the floor is met; it's the stock they wait for");
    assert.equal(floored.waitingForStock, 3);

    const timedOut = planExitPayouts(exits, {
      nowSeconds: NOW,
      exitFeeBps: flat,
      minExitBatchSize: 3,
      maxExitHoldSeconds: 300,
      zcashStockZat: 150_000_000n,
    });
    assert.deepEqual(timedOut.batch!.payouts.map((p) => p.id), ["a", "b"]);
    assert.isTrue(timedOut.batch!.belowAnonymityFloor);
  });

  it("splits a swap's Zolana ZEC across its exits pro rata, never exceeding what arrived", () => {
    const values = splitSwapProceeds(
      [
        { id: "a", amount: 1_000_000_000n },
        { id: "b", amount: 3_000_000_000n },
      ],
      80_000_001n
    );
    assert.deepEqual(values, [
      { id: "a", zecValueZat: 20_000_000n },
      { id: "b", zecValueZat: 60_000_000n },
    ]);
  });
});

describe("federation: Zallet client", () => {
  it("sends z_sendmany with a null fee and returns the broadcast txids", async () => {
    const server = await fakeServer(({ body }) => {
      if (body.method === "z_sendmany") return { result: "opid-1", error: null, id: body.id };
      return { result: [{ id: "opid-1", status: "success", result: { txids: ["abc"], broadcast: true } }], error: null, id: body.id };
    });
    try {
      const client = new ZalletClient(server.url, { user: "federation", password: "secret" });
      const opid = await client.sendMany("u1federation", [{ address: "u1user", amountZat: 150_000_000n }], "FullPrivacy");
      const txids = await client.waitForOperation(opid, { pollMs: 1 });
      assert.deepEqual(txids, ["abc"]);

      const send = server.requests[0];
      assert.equal(send.body.method, "z_sendmany");
      assert.deepEqual(send.body.params, ["u1federation", [{ address: "u1user", amount: 1.5 }], null, null, "FullPrivacy"]);
      assert.equal(send.headers.authorization, `Basic ${Buffer.from("federation:secret").toString("base64")}`);
    } finally {
      await server.close();
    }
  });

  it("refuses an operation that built transactions without broadcasting them", async () => {
    const server = await fakeServer(({ body }) => ({
      result: [{ id: "opid-2", status: "success", result: { txids: ["abc"], broadcast: false } }],
      error: null,
      id: body.id,
    }));
    try {
      const client = new ZalletClient(server.url);
      let caught: unknown;
      await client.waitForOperation("opid-2", { pollMs: 1 }).catch((err) => (caught = err));
      assert.include(String(caught), "did not broadcast");
      assert.notInstanceOf(caught, ZalletOperationFailedError, "built-but-unbroadcast is not a clean failure");
    } finally {
      await server.close();
    }
  });

  it("reports a failed operation as a distinct error, since nothing was sent", async () => {
    const server = await fakeServer(({ body }) => ({
      result: [{ id: "opid-3", status: "failed", error: { code: -6, message: "Insufficient funds" } }],
      error: null,
      id: body.id,
    }));
    try {
      let caught: unknown;
      await new ZalletClient(server.url).waitForOperation("opid-3", { pollMs: 1 }).catch((err) => (caught = err));
      assert.instanceOf(caught, ZalletOperationFailedError);
    } finally {
      await server.close();
    }
  });

  it("reads a transaction's confirmations, counting unknown and conflicted ones as unconfirmed", async () => {
    const server = await fakeServer(({ body }) => {
      const ok = (result: unknown) => ({ result, error: null, id: body.id });
      const fail = (code: number, message: string) => ({ result: null, error: { code, message }, id: body.id });
      switch (body.params[0]) {
        case "tx-mined":
          return ok({ txid: "tx-mined", status: "mined", confirmations: 12 });
        case "tx-conflicted":
          return ok({ txid: "tx-conflicted", confirmations: -1 });
        case "tx-unknown":
          return fail(-5, "Invalid or non-wallet transaction id");
        default:
          return fail(-28, "Loading wallet");
      }
    });
    try {
      const client = new ZalletClient(server.url);
      assert.equal(await client.transactionConfirmations("tx-mined"), 12);
      assert.equal(await client.transactionConfirmations("tx-conflicted"), 0);
      assert.equal(await client.transactionConfirmations("tx-unknown"), 0);
      assert.equal(server.requests[0].body.method, "z_viewtransaction");
      let message = "";
      await client.transactionConfirmations("tx-warming-up").catch((err) => (message = String(err)));
      assert.include(message, "Loading wallet", "a Zallet outage aborts the run instead of reading as unconfirmed");
    } finally {
      await server.close();
    }
  });

  it("reads an output's memo from z_viewtransaction by pool, index and account, and returns null for one it can't show", async () => {
    const memo = "7a" + "00".repeat(511);
    const saplingMemo = "f5" + "00".repeat(511);
    const server = await fakeServer(({ body }) => {
      const ok = (result: unknown) => ({ result, error: null, id: body.id });
      const fail = (code: number, message: string) => ({ result: null, error: { code, message }, id: body.id });
      switch (body.params[0]) {
        case "tx-deposit":
          return ok({
            outputs: [
              { pool: "ironwood", action: 0, account_uuid: "user-account", walletInternal: true, memo: "f6" + "00".repeat(511) },
              { pool: "ironwood", action: 1, account_uuid: "federation-account", walletInternal: false, memo },
              { pool: "sapling", output: 1, account_uuid: "federation-account", walletInternal: false, memo: saplingMemo },
            ],
          });
        case "tx-unknown":
          return fail(-5, "Invalid or non-wallet transaction id");
        default:
          return fail(-28, "Loading wallet");
      }
    });
    try {
      const client = new ZalletClient(server.url);
      assert.equal(await client.outputMemo("tx-deposit", "ironwood", 1, "federation-account"), memo);
      assert.equal(await client.outputMemo("tx-deposit", "sapling", 1, "federation-account"), saplingMemo, "Sapling indexes by `output`");
      assert.isNull(await client.outputMemo("tx-deposit", "ironwood", 0, "federation-account"), "another account's output");
      assert.isNull(await client.outputMemo("tx-deposit", "ironwood", 2, "federation-account"));
      assert.isNull(await client.outputMemo("tx-unknown", "ironwood", 0, "federation-account"));
      assert.equal(server.requests[0].body.method, "z_viewtransaction");

      let message = "";
      await client.outputMemo("tx-warming-up", "ironwood", 0, "federation-account").catch((err) => (message = String(err)));
      assert.include(message, "Loading wallet", "a Zallet outage aborts the run instead of reading as no memo");
    } finally {
      await server.close();
    }
  });

  it("reads the change of an unmined send from z_viewtransaction, and nothing once it's mined or expired", async () => {
    const outputs = [
      { pool: "ironwood", action: 0, account_uuid: "federation-account", walletInternal: true, valueZat: 155_990_000 },
      { pool: "ironwood", action: 1, account_uuid: "federation-account", walletInternal: true, valueZat: 155_990_000 },
      { pool: "ironwood", action: 2, outgoing: true, walletInternal: false, valueZat: 1_000_000 },
      { pool: "ironwood", action: 3, account_uuid: "user-account", walletInternal: true, valueZat: 7 },
    ];
    const server = await fakeServer(({ body }) => {
      const ok = (result: unknown) => ({ result, error: null, id: body.id });
      const fail = (code: number, message: string) => ({ result: null, error: { code, message }, id: body.id });
      switch (body.params[0]) {
        case "tx-waiting":
          return ok({ status: "waiting", confirmations: 0, outputs });
        case "tx-expiring":
          return ok({ status: "expiringsoon", confirmations: 0, outputs });
        case "tx-mined":
          return ok({ status: "mined", confirmations: 1, outputs });
        case "tx-expired":
          return ok({ status: "expired", confirmations: 0, outputs });
        case "tx-unknown":
          return fail(-5, "Invalid or non-wallet transaction id");
        default:
          return fail(-28, "Loading wallet");
      }
    });
    try {
      const client = new ZalletClient(server.url);
      assert.equal(await client.pendingChangeZat("tx-waiting", "federation-account"), 311_980_000n, "only this account's change");
      assert.equal(await client.pendingChangeZat("tx-expiring", "federation-account"), 311_980_000n);
      assert.isNull(await client.pendingChangeZat("tx-mined", "federation-account"), "the listing shows it now");
      assert.isNull(await client.pendingChangeZat("tx-expired", "federation-account"), "it will never be mined");
      assert.isNull(await client.pendingChangeZat("tx-unknown", "federation-account"));

      let message = "";
      await client.pendingChangeZat("tx-warming-up", "federation-account").catch((err) => (message = String(err)));
      assert.include(message, "Loading wallet", "a Zallet outage aborts the run instead of reading as no change");
    } finally {
      await server.close();
    }
  });

  it("classifies exit payout addresses with z_listunifiedreceivers, and throws when Zallet itself fails", async () => {
    const server = await fakeServer(({ body }) => {
      const ok = (result: unknown) => ({ result, error: null, id: body.id });
      const fail = (code: number, message: string) => ({ result: null, error: { code, message }, id: body.id });
      switch (body.params[0]) {
        case "u1orchard":
          return ok({ p2pkh: "t1x", orchard: "u1orchardonly" });
        case "u1sapling":
          return ok({ sapling: "zs1x" });
        case "u1transparent":
          return ok({ p2pkh: "t1x" });
        case "garbage":
          return fail(-5, "Invalid address");
        case "zs1legacy":
          return fail(-8, "Address is not a unified address");
        default:
          return fail(-28, "Loading wallet: u1warmingup");
      }
    });
    try {
      const client = new ZalletClient(server.url);
      assert.isNull(await client.payoutAddressProblem("u1orchard"), "an Orchard receiver is payable — Ironwood reuses it");
      assert.isNull(await client.payoutAddressProblem("u1sapling"));
      assert.include(await client.payoutAddressProblem("u1transparent"), "no shielded receiver");
      assert.include(await client.payoutAddressProblem("garbage"), "not a valid Zcash address");
      assert.include(await client.payoutAddressProblem("zs1legacy"), "not a unified address");
      assert.equal(server.requests[0].body.method, "z_listunifiedreceivers");

      let message = "";
      await client.payoutAddressProblem("u1warmingup").catch((err) => (message = String(err)));
      assert.include(message, "-28", "a Zallet failure must abort the run, not mark exits as bad addresses");
      assert.notInclude(message, "u1warmingup", "payout addresses stay out of logs");
    } finally {
      await server.close();
    }
  });
});

describe("planning a join-split settlement", () => {
  const RECIPIENT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const op = (over: Partial<UnsettledJoinSplitOp> = {}): UnsettledJoinSplitOp =>
    withPayoutOpening({
      id: "op1",
      assetId: 3,
      owed: 11_000n,
      feeZat: 1_000n,
      createdAt: 1,
      action: "WithdrawToSolana",
      recipient: RECIPIENT,
      ...over,
    });

  const assertBalances = (batch: { totalZat: bigint; operatorZat: bigint }, owed: bigint) =>
    assert.equal(batch.totalZat + batch.operatorZat, owed, "a batch must account for every zat it closes");

  it("pays a withdrawal its amount less the fee, and the fee to the federation", () => {
    const { batches, needsReview } = planJoinSplitSettlement([op()]);
    assert.lengthOf(needsReview, 0);
    assert.lengthOf(batches, 1);
    assert.equal(batches[0].totalZat, 10_000n);
    assert.equal(batches[0].operatorZat, 1_000n);
    assert.lengthOf(batches[0].payouts, 1);
    assertBalances(batches[0], 11_000n);
  });

  it("★ takes the asset's withdrawal fee from a withdrawal's payout, into the lump, and from nothing else", () => {
    const { batches } = planJoinSplitSettlement([
      op({ id: "w", withdrawFeeBps: 25 }),
      op({ id: "x", action: "ExitToZcash", zcashAddress: "u1x", withdrawFeeBps: 25 }),
      op({ id: "i", action: "Internal", owed: 1_000n, withdrawFeeBps: 25 }),
      op({ id: "c", action: "Cover", owed: 5_000n, feeZat: 0n, withdrawFeeBps: 25 }),
    ]);
    const [batch] = batches;
    assert.deepEqual(batch.payouts.map((p) => [p.id, p.amountZat]), [["w", 9_975n]]);
    assert.equal(batch.withdrawFeeValue, 25n);
    assert.equal(batch.operatorZat, 1_000n + 25n + 11_000n + 1_000n + 5_000n);
    assertBalances(batch, 11_000n + 11_000n + 1_000n + 5_000n);
  });

  it("★ never routes value back to the vault: there is no retained lump", () => {
    const plan = planJoinSplitSettlement([
      op({ id: "a", action: "Internal", owed: 1_000n, feeZat: 1_000n }),
      op({ id: "b", action: "ExitToZcash", owed: 5_000n, feeZat: 500n }),
    ]);
    assert.lengthOf(plan.batches, 1);
    assert.equal(plan.batches[0].totalZat, 0n, "neither operation pays a user from this vault");
    assert.equal(plan.batches[0].operatorZat, 6_000n);
    assert.notProperty(plan.batches[0], "retainedZat");
    assertBalances(plan.batches[0], 6_000n);
  });

  it("puts one batch per asset, never one spanning assets", () => {
    const plan = planJoinSplitSettlement([op({ id: "a", assetId: 3 }), op({ id: "b", assetId: 9 })]);
    assert.deepEqual(
      plan.batches.map((b) => b.assetId),
      [3, 9],
      "the vault is per asset, so a batch cannot span them"
    );
  });

  it("sends to review what the program would reject, instead of bouncing the whole batch", () => {
    const plan = planJoinSplitSettlement([
      op({ id: "no-payload", action: undefined }),
      op({ id: "no-recipient", recipient: undefined }),
      op({ id: "greedy-fee", owed: 100n, feeZat: 500n }),
      op({ id: "odd-internal", action: "Internal", owed: 9_000n, feeZat: 1_000n }),
      op({ id: "fine" }),
    ]);
    assert.deepEqual(
      plan.needsReview.map((r) => r.id).sort(),
      ["greedy-fee", "no-payload", "no-recipient", "odd-internal"],
      "one bad entry would fail the whole transaction, so it never enters the batch"
    );
    assert.deepEqual(plan.batches[0].opIds, ["fine"]);
  });

  it("★ settles a withdrawal only as its commitment says: an intent that doesn't open it goes to review", () => {
    const committed = op({ id: "committed" });
    const plan = planJoinSplitSettlement([
      committed,
      { ...committed, id: "other-amount", payoutAmount: 9_999n },
      { ...committed, id: "other-wallet", recipient: "So11111111111111111111111111111111111111112" },
      { ...committed, id: "no-salt", payoutSalt: undefined },
    ]);
    assert.deepEqual(plan.needsReview.map((r) => r.id).sort(), ["no-salt", "other-amount", "other-wallet"]);
    assert.deepEqual(plan.batches[0].openings[0].amount, 10_000n);
  });

  it("sends to review a withdrawal that commits to more than it may pay after fees", () => {
    const plan = planJoinSplitSettlement([op({ id: "greedy", payoutAmount: 10_001n })]);
    assert.match(plan.needsReview[0].problem, /more than the 10000/);
  });

  it("splits an asset's operations into batches small enough for one transaction", () => {
    const ops = Array.from({ length: MAX_SETTLEMENT_OPS * 2 + 1 }, (_, i) => op({ id: `op${i}`, createdAt: i }));
    const plan = planJoinSplitSettlement(ops);
    assert.deepEqual(plan.batches.map((b) => b.opIds.length), [MAX_SETTLEMENT_OPS, MAX_SETTLEMENT_OPS, 1]);
    assert.isTrue(plan.batches.every((b) => b.openings.length === b.opIds.length));
  });

  it("takes the oldest operations first, so none is passed over forever", () => {
    const plan = planJoinSplitSettlement([
      op({ id: "new", createdAt: 300 }),
      op({ id: "old", createdAt: 1 }),
      op({ id: "middle", createdAt: 100 }),
    ]);
    assert.deepEqual(plan.batches[0].opIds, ["old", "middle", "new"]);
  });

  it("omits a payout that would be zero rather than sending nothing somewhere", () => {
    // A withdrawal whose fee is its whole value pays the relayer and nobody else.
    const plan = planJoinSplitSettlement([op({ owed: 1_000n, feeZat: 1_000n })]);
    assert.lengthOf(plan.batches[0].payouts, 0);
    assert.equal(plan.batches[0].operatorZat, 1_000n);
    assertBalances(plan.batches[0], 1_000n);
  });
});

describe("the asset deposit memo", () => {
  const notePubkey = Buffer.alloc(32, 7);
  const viewPubkey = Buffer.alloc(32, 9);
  const refundAddress = "u1" + "q".repeat(139);

  it("★ fits a Zcash memo, which a join-split proof does not", () => {
    const memo = encodeAssetDepositMemo({ assetId: 3, notePubkey, viewPubkey, refundAddress });
    assert.isAtMost(Buffer.byteLength(memo), 512);
    assert.deepEqual(parseAssetDepositMemo(memo), { assetId: 3, notePubkey, viewPubkey, refundAddress });
  });

  it("works without a refund address, and keeps one when given", () => {
    const bare = encodeAssetDepositMemo({ assetId: 0, notePubkey, viewPubkey });
    assert.deepEqual(parseAssetDepositMemo(bare), { assetId: 0, notePubkey, viewPubkey });
  });

  it("refuses a note pubkey that could not be a Poseidon output", () => {
    // Above the BN254 scalar field.
    const tooBig = Buffer.alloc(32, 0xff);
    const memo = `zpool2:3:${tooBig.toString("hex")}${viewPubkey.toString("hex")}`;
    assert.isNull(parseAssetDepositMemo(memo));
  });

  it("is not confused with the stock top-up memo", () => {
    const asset = encodeAssetDepositMemo({ assetId: 3, notePubkey, viewPubkey });
    assert.notEqual(asset, STOCK_TOPUP_MEMO);
    assert.isNull(parseAssetDepositMemo(STOCK_TOPUP_MEMO));
  });

  it("refuses a malformed address, an over-long asset id and a stray field", () => {
    assert.isNull(parseAssetDepositMemo(`zpool2:3:${notePubkey.toString("hex")}`), "half an address");
    assert.isNull(parseAssetDepositMemo(`zpool2:256:${"00".repeat(64)}`), "asset id out of range");
    assert.isNull(parseAssetDepositMemo(`zpool2:3:${"00".repeat(64)}:u1abc:extra`), "a stray field");
  });
});

describe("pool asset fees", () => {
  it("rounds both fees down, as the program does", () => {
    assert.equal(poolDepositFee(100_000n, 50), 500n);
    assert.equal(poolDepositFee(199n, 50), 0n, "too small to owe a whole unit owes nothing");
    assert.equal(poolWithdrawalFee(10_000n, 25), 25n);
    assert.equal(poolDepositFee(123_456n, 0), 0n);
  });

  it("★ finds the exact amount that leaves a payout after its fee, for every payout", () => {
    for (const bps of [0, 1, 25, 50, 99, 100]) {
      for (let after = 0n; after < 30_000n; after += 7n) {
        const before = amountBeforeFee(after, bps);
        assert.equal(before - (before * BigInt(bps)) / 10_000n, after, `${after} at ${bps} bps`);
        if (before > 0n) {
          const less = before - 1n;
          assert.isBelow(Number(less - (less * BigInt(bps)) / 10_000n), Number(after), "and it is the smallest");
        }
      }
    }
  });

  it("charges an operation in flight across a change the lower of the two fees, for the grace period", () => {
    const raised = { withdrawFeeBps: 50, prevWithdrawFeeBps: 10, withdrawFeeChangedAt: 1_000_000 };
    assert.equal(withdrawFeeBpsAt(raised, 999_000), 10, "made before the raise");
    assert.equal(withdrawFeeBpsAt(raised, 1_000_000 + POOL_FEE_GRACE_SECS - 1), 10, "made before the user could see it");
    assert.equal(withdrawFeeBpsAt(raised, 1_000_000 + POOL_FEE_GRACE_SECS), 50);
    const cut = { withdrawFeeBps: 10, prevWithdrawFeeBps: 50, withdrawFeeChangedAt: 1_000_000 };
    assert.equal(withdrawFeeBpsAt(cut, 999_000), 10, "a cut applies at once, even to operations made before it");
    assert.equal(withdrawFeeBpsAt({ withdrawFeeBps: 0, prevWithdrawFeeBps: 0, withdrawFeeChangedAt: 0 }, 5), 0);
  });
});
