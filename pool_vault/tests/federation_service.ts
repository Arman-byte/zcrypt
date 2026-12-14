import { assert } from "chai";
import { BufferPolicy } from "../federation/buffer";
import {
  FederationConfig,
  FederationDeps,
  MAX_REFUND_ATTEMPTS,
  NotSentError,
  PendingExit,
  REORG_LIMIT_BLOCKS,
  SwapNotSentError,
  runOnce,
  withoutZcash,
} from "../federation/service";
import { FederationState } from "../federation/state";
import { coverOwed, parseCoverReturnUnits } from "../federation/cover_return";
import { STOCK_TOPUP_MEMO, encodeAssetDepositMemo } from "../federation/memo";
import { ASSETS, Asset, UnsettledJoinSplitOp } from "../federation/planner";
import { withPayoutOpening } from "./payout_fixture";
import { PriceUnavailableError } from "../federation/prices";
import { UnspentOutput, ZalletRpcError } from "../federation/zallet";

/// A fixed on-chain `requested_at` for exit fixtures, in unix seconds.
const REQUESTED_AT = 1_800_000_000;
const NOW_MS = (REQUESTED_AT + 60) * 1000;
const MINUTE_MS = 60_000;
const REFUND = "u1refundaddress";
/// The pool's assets, as the fake program reports them.
const ZEC_ASSET = 40;
const SOL_ASSET = 41;
const USDC_ASSET = 42;
const POOL_ASSETS: Record<number, Asset> = { [ZEC_ASSET]: ASSETS.ZEC, [SOL_ASSET]: ASSETS.SOL, [USDC_ASSET]: ASSETS.USDC };
const ASSET_ID: Record<Asset, number> = { ZEC: ZEC_ASSET, SOL: SOL_ASSET, USDC: USDC_ASSET };
/// The note address a deposit memo names, by default.
const NOTE_PUBKEY = Buffer.alloc(32, 0x11);
const VIEW_PUBKEY = Buffer.alloc(32, 0x22);
const depositMemo = (assetId = ZEC_ASSET, refundAddress: string | undefined = REFUND) =>
  encodeAssetDepositMemo({ assetId, notePubkey: NOTE_PUBKEY, viewPubkey: VIEW_PUBKEY, ...(refundAddress ? { refundAddress } : {}) });
const PRICES: Record<Asset, number> = { ZEC: 1_000, SOL: 1_000, USDC: 1 };
const textMemoHex = (text: string) => Buffer.concat([Buffer.from(text), Buffer.alloc(512 - text.length)]).toString("hex");
/// What Zallet's z_listunspent shows for a note whose memo it hasn't stored yet.
const MEMO_PLACEHOLDER = "TODO: Always enhance every note";

function shieldedDeposit(txid: string, valueZat: number, confirmations = 10, memoText = depositMemo()): UnspentOutput {
  return {
    txid,
    pool: "orchard",
    outindex: 0,
    confirmations,
    account_uuid: "federation-account",
    value: valueZat / 1e8,
    valueZat,
    memo: textMemoHex(memoText),
    is_watch_only: false,
    walletInternal: false,
  };
}

/// Spendable change: ZEC the federation already owns, i.e. Zcash stock.
function stockNote(valueZat: number): UnspentOutput {
  return {
    txid: `stock-${valueZat}`,
    pool: "orchard",
    outindex: 1,
    confirmations: 100,
    account_uuid: "federation-account",
    value: valueZat / 1e8,
    valueZat,
    is_watch_only: false,
    walletInternal: true,
  };
}

const zecExit = (id: string, overrides: Partial<PendingExit> = {}): PendingExit => ({
  id,
  asset: ASSETS.ZEC,
  amount: 99_000_000n,
  zcashAddress: `u1${id}`,
  requestedAt: REQUESTED_AT,
  ...overrides,
});

const OP_FEE = 1_000_000n;

/// The exit-shaped join-split an exit fixture stands for.
const exitOp = (exit: PendingExit): UnsettledJoinSplitOp => ({
  id: exit.id,
  // An exit on a mint the federation can't price sits on an asset of its own.
  assetId: exit.asset ? ASSET_ID[exit.asset] : 0,
  asset: exit.asset,
  owed: exit.amount,
  feeZat: 0n,
  createdAt: exit.requestedAt,
  action: exit.problem ? undefined : "ExitToZcash",
  zcashAddress: exit.zcashAddress || undefined,
  problem: exit.problem,
});

const BUFFER: BufferPolicy = {
  solanaLowZat: 500_000_000n,
  solanaTargetZat: 1_000_000_000n,
  maxTradeZat: 300_000_000n,
  minTradeZat: 10_000_000n,
  minSecondsBetweenTrades: 600,
};

interface FakeOptions {
  /// The account's unspent notes, read by reference on every call.
  outputs?: UnspentOutput[];
  exits?: PendingExit[];
  state?: FederationState;
  config?: Partial<FederationConfig>;
  now?: () => number;
  randomInt?: (maxExclusive: number) => number;
  /// Payout addresses the fake wallet refuses, mapped to the reason.
  badAddresses?: Record<string, string>;
  refundSendOutcome?: "refused" | "unknown";
  payoutSendOutcome?: "refused" | "unknown";
  /// The operator's Zolana ZEC, read and updated in place. Defaults to 10 ZEC.
  stock?: { solanaZat: bigint };
  /// The operator's USDC, read and updated in place. Defaults to none.
  usdc?: { balance: bigint };
  confirmations?: Record<string, number>;
  /// The chain tip the wallet reports; "fails" throws.
  chainHeight?: number | "fails";
  /// The memos (hex) the wallet can read from transactions, by `txid:index`.
  transactionMemos?: Record<string, string>;
  /// The change of unmined sends, by txid. Read at call time.
  pendingChange?: Record<string, bigint>;
  /// A swap that fails before sending, or with its outcome unknown. Read at call time.
  swapOutcome?: "not_sent" | "unknown";
  /// How well a swap fills against the oracle, per mille (1000 = exactly fair).
  swapFillPerMille?: bigint;
  /// A buffer buy that fails before sending, or with its outcome unknown. Read at call time.
  buyOutcome?: "not_sent" | "unknown";
  /// The oracle has no trustworthy price. Read at call time.
  pricesUnavailable?: boolean;
  /// A settlement that fails. Read at call time.
  settleOutcome?: "fails";
  usdcTracked?: boolean;
  joinSplitOps?: UnsettledJoinSplitOp[];
  /// Which token each pool asset holds; an id not listed doesn't exist.
  poolAssets?: Record<number, Asset>;
  expiry?: { chainHeight: number; transactions: Record<string, { status: string; expiryHeight: number } | null> };
}

function fakeFederation(options: FakeOptions) {
  const calls = {
    sendMany: [] as { from: string; payments: { address: string; amountZat: bigint }[]; policy?: string }[],
    assetNotes: [] as { assetId: number; notePubkey: string; amount: bigint; source: string }[],
    swaps: [] as { asset: string; amount: bigint; minZatOut: bigint }[],
    buys: [] as { zat: bigint; maxUsdcIn: bigint }[],
    returns: [] as { asset: Asset; amount: bigint; relayer: string; maxZatIn: bigint }[],
    assetBuys: [] as { asset: string; amount: bigint; maxZatIn: bigint }[],
    refundNotes: [] as { assetId: number; notePubkey: string; viewPubkey: string; amount: bigint }[],
    /// The order money moved in: Zcash payouts, settlements and swaps.
    sequence: [] as ("pay" | "settle" | "swap")[],
    settlements: [] as {
      assetId: number;
      opIds: string[];
      payouts: { recipient: string; amountZat: bigint }[];
      totalZat: bigint;
      operatorZat: bigint;
    }[],
  };
  const logs: string[] = [];
  const stock = options.stock ?? { solanaZat: 1_000_000_000n };
  const usdc = options.usdc ?? { balance: 0n };
  // An exit is a join-split whose intent is ExitToZcash.
  const exitOps = new Map<string, UnsettledJoinSplitOp>();
  const allOps = () => [
    ...(options.joinSplitOps ?? []),
    ...(options.exits ?? []).map((exit) => {
      if (!exitOps.has(exit.id)) exitOps.set(exit.id, exitOp(exit));
      return exitOps.get(exit.id)!;
    }),
  ];
  /// The exits whose operations a settlement has closed: what "fulfilled" is now.
  const closedExits = () => calls.settlements.flatMap((batch) => batch.opIds).filter((id) => exitOps.has(id));
  const deps: FederationDeps = {
    zcash: {
      listUnspent: async () => options.outputs ?? [],
      sendMany: async (from, payments, policy) => {
        calls.sendMany.push({ from, payments, policy });
        calls.sequence.push("pay");
        const outcome = payments[0].address === REFUND ? options.refundSendOutcome : options.payoutSendOutcome;
        if (outcome === "refused") throw new ZalletRpcError("z_sendmany", -6, `Insufficient funds paying ${payments[0].address}`);
        if (outcome === "unknown") throw new Error(`socket hang up while paying ${payments[0].address}`);
        return `op-${calls.sendMany.length}`;
      },
      waitForOperation: async (operationId) => [`zcash-tx-for-${operationId}`],
      payoutAddressProblem: async (address) => options.badAddresses?.[address] ?? null,
      transactionConfirmations: async (txid) => options.confirmations?.[txid] ?? 0,
      outputMemo: async (txid, _pool, outputIndex) => options.transactionMemos?.[`${txid}:${outputIndex}`] ?? null,
      pendingChangeZat: async (txid) => options.pendingChange?.[txid] ?? null,
      ...(options.chainHeight !== undefined
        ? {
            chainHeight: async () => {
              if (options.chainHeight === "fails") throw new Error("Zallet is unreachable");
              return options.chainHeight as number;
            },
          }
        : {}),
      ...(options.expiry
        ? {
            transactionExpiry: async (txid: string) => {
              const tx = options.expiry!.transactions[txid];
              return tx ? { ...tx, chainHeight: options.expiry!.chainHeight } : null;
            },
          }
        : {}),
    },
    solana: {
      poolAssetKind: async (assetId: number) => (options.poolAssets ?? POOL_ASSETS)[assetId] ?? null,
      depositAssetNote: async (assetId, address, amount, source) => {
        // Like the chain: a note the stock can't pay for fails at preflight.
        if (stock.solanaZat < amount) throw new NotSentError("insufficient Zolana ZEC");
        calls.assetNotes.push({ assetId, notePubkey: address.notePubkey.toString("hex"), amount, source });
        stock.solanaZat -= amount;
        return "asset-note-signature";
      },
      // Like the chain: a settled join-split's record is closed and stops being reported.
      unsettledJoinSplitOps: async () =>
        allOps()
          .filter((op) => !calls.settlements.some((batch) => batch.opIds.includes(op.id)))
          .map(withPayoutOpening),
      settleJoinSplitBatch: async (batch) => {
        if (options.settleOutcome === "fails") throw new Error("blockhash not found");
        calls.settlements.push({
          assetId: batch.assetId,
          opIds: batch.opIds,
          payouts: batch.payouts.map((payout) => ({ recipient: payout.recipient, amountZat: payout.amountZat })),
          totalZat: batch.totalZat,
          operatorZat: batch.operatorZat,
        });
        calls.sequence.push("settle");
        const asset = allOps().find((op) => op.id === batch.opIds[0])?.asset;
        if (options.usdcTracked && asset === ASSETS.USDC) usdc.balance += batch.operatorZat;
        return "solana-signature";
      },
      zecBalance: async () => stock.solanaZat,
      usdcBalance: async () => usdc.balance,
      swapToZec: async (asset, amount, minZatOut) => {
        calls.swaps.push({ asset, amount, minZatOut });
        calls.sequence.push("swap");
        if (options.swapOutcome === "not_sent") throw new SwapNotSentError("pool account unavailable");
        if (options.swapOutcome === "unknown") throw new Error("block height exceeded while confirming");
        const receivedZat = (amount * (options.swapFillPerMille ?? 1000n)) / 10_000n;
        if (receivedZat < minZatOut) throw new SwapNotSentError(`worst-case fill ${receivedZat} zat is below the oracle bound`);
        if (options.usdcTracked && asset === ASSETS.USDC) {
          if (usdc.balance < amount) throw new Error("custom program error: 0x1 (insufficient funds)");
          usdc.balance -= amount;
        }
        stock.solanaZat += receivedZat;
        return { signature: "swap-signature", receivedZat };
      },
      buyZecWithUsdc: async (zat, maxUsdcIn) => {
        calls.buys.push({ zat, maxUsdcIn });
        if (options.buyOutcome === "not_sent") throw new SwapNotSentError("worst-case cost is above the oracle bound");
        if (options.buyOutcome === "unknown") throw new Error("block height exceeded while confirming");
        const spentUsdc = zat * 10n;
        if (spentUsdc > maxUsdcIn || spentUsdc > usdc.balance) throw new SwapNotSentError("can't afford it");
        usdc.balance -= spentUsdc;
        stock.solanaZat += zat;
        return { signature: "buy-signature", receivedZat: zat, spentUsdc };
      },
      buyAssetWithZec: async (asset, amount, maxZatIn) => {
        calls.assetBuys.push({ asset, amount, maxZatIn });
        const spentZat = amount / 10n;
        stock.solanaZat -= spentZat;
        return { signature: "asset-buy-signature", spentZat };
      },
      depositBoughtNote: async (assetId, address, amount) => {
        calls.refundNotes.push({ assetId, notePubkey: address.notePubkey.toString("hex"), viewPubkey: address.viewPubkey.toString("hex"), amount });
        if (assetId === 40) stock.solanaZat -= amount;
        return "refund-note-signature";
      },
      returnCover: async (asset, amount, relayer, maxZatIn) => {
        calls.returns.push({ asset, amount, relayer, maxZatIn });
        // At the fake oracle, a lamport is a tenth of a zatoshi.
        const spentZat = asset === ASSETS.ZEC ? amount : amount / 10n;
        stock.solanaZat -= spentZat;
        return { signature: "return-signature", spentZat };
      },
    },
    prices: {
      usdPrice: async (asset) => {
        if (options.pricesUnavailable) throw new PriceUnavailableError("price is 300s old (limit 120s)");
        return { price: PRICES[asset], confidence: 0, publishTime: REQUESTED_AT };
      },
    },
    state: options.state ?? new FederationState(),
    now: options.now ?? (() => NOW_MS),
    randomInt: options.randomInt,
    log: (message) => logs.push(message),
    config: {
      zcashAccountUuid: "federation-account",
      zcashShieldedAddress: "u1federation",
      // A flat 0.5% unless a test turns direction-based fees on.
      fees: { baseFeeBps: 50, maxAdjustBps: 0, stepBps: 25, minFeeBps: 0, targetSolanaShare: 0.5, graceMs: 10 * MINUTE_MS },
      zcashTxFeeZat: 20_000,
      minConfirmations: 3,
      maxPriceDeviationBps: 200,
      // Exit-shaped join-splits close as soon as they're paid, unless a test is about the delay.
      exitSettleDelaySeconds: 0,
      ...options.config,
    },
  };
  return { deps, calls, logs, stock, usdc, closedExits };
}

describe("federation service: entry", () => {
  /// A deposit's note, as the fake program records it.
  const noteFor = (source: string, amount = 99_500_000n) => ({
    assetId: ZEC_ASSET,
    notePubkey: NOTE_PUBKEY.toString("hex"),
    amount,
    source,
  });

  it("still funds a deposit whose note a federation send spent before it was decided, but not one a reorg dropped", async () => {
    const outputs = [shieldedDeposit("tx-spent", 100_000_000, 2), shieldedDeposit("tx-dropped", 100_000_000, 2)];
    const { deps, calls } = fakeFederation({
      outputs,
      confirmations: { "tx-spent": 12, "tx-dropped": 0 },
      transactionMemos: { "tx-spent:0": textMemoHex(depositMemo()), "tx-dropped:0": textMemoHex(depositMemo()) },
    });

    await runOnce(deps);
    assert.isEmpty(calls.assetNotes, "not yet confirmed");

    outputs.length = 0;
    await runOnce(deps);

    assert.deepEqual(calls.assetNotes, [noteFor("tx-spent:0")]);
    assert.deepEqual(
      deps.state.observedDeposits().map((d) => d.txid),
      ["tx-dropped"],
      "an unconfirmed deposit stays remembered and owed, never funded"
    );
  });

  it("sets aside a deposit whose note is already spent when its memo can't be read again", async () => {
    const outputs = [shieldedDeposit("tx-gone", 100_000_000, 2)];
    const { deps, calls } = fakeFederation({ outputs, confirmations: { "tx-gone": 12 } });

    await runOnce(deps);
    outputs.length = 0;
    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
    assert.isEmpty(calls.assetNotes);
    assert.deepInclude(deps.state.rejectedDeposits()[0].refund, { status: "unrefundable" });
    assert.include(deps.state.rejectedDeposits()[0].refund.note!, "read its memo in Zallet by txid");
  });

  it("reads a deposit's memo from its transaction when Zallet lists the note before storing the memo", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [{ ...shieldedDeposit("tx-new", 100_000_000), memo: MEMO_PLACEHOLDER }],
      transactionMemos: { "tx-new:0": textMemoHex(depositMemo()) },
    });

    await runOnce(deps);

    assert.deepEqual(calls.assetNotes, [noteFor("tx-new:0")]);
    assert.isEmpty(calls.sendMany, "a valid deposit is never refunded");
  });

  it("holds a deposit whose memo can't be read yet, neither funding nor refunding it, and funds it once the memo appears", async () => {
    const outputs: UnspentOutput[] = [
      { ...shieldedDeposit("tx-placeholder", 100_000_000), memo: MEMO_PLACEHOLDER },
      // Some Zallet builds omit the memo instead.
      { ...shieldedDeposit("tx-omitted", 100_000_000), memo: undefined },
    ];
    const { deps, calls, logs } = fakeFederation({ outputs });

    await runOnce(deps);

    assert.isEmpty(calls.assetNotes);
    assert.isEmpty(calls.sendMany);
    assert.isEmpty(deps.state.rejectedDeposits());
    assert.deepEqual(
      deps.state.observedDeposits().map((d) => [d.txid, d.memoUnread]),
      [
        ["tx-placeholder", true],
        ["tx-omitted", true],
      ],
      "remembered, so still owed"
    );
    assert.isTrue(logs.some((message) => message.includes("deposit tx-placeholder:0 waits: Zallet can't show its memo yet")));

    outputs[0] = shieldedDeposit("tx-placeholder", 100_000_000);
    outputs[1] = shieldedDeposit("tx-omitted", 100_000_000);
    await runOnce(deps);
    assert.deepEqual(calls.assetNotes.map((n) => n.source), ["tx-placeholder:0", "tx-omitted:0"]);
    assert.isEmpty(calls.sendMany);
  });

  it("marks a memo read after the first sighting, so the deposit is funded from its transaction if its note is spent first", async () => {
    const outputs: UnspentOutput[] = [{ ...shieldedDeposit("tx-late", 100_000_000, 1), memo: MEMO_PLACEHOLDER }];
    const { deps, calls } = fakeFederation({
      outputs,
      confirmations: { "tx-late": 12 },
      transactionMemos: {},
    });

    await runOnce(deps);
    outputs[0] = shieldedDeposit("tx-late", 100_000_000, 2);
    await runOnce(deps);
    assert.isEmpty(calls.assetNotes, "not yet confirmed");
    assert.notProperty(deps.state.observedDeposits()[0], "memoUnread");

    outputs.length = 0;
    deps.zcash.outputMemo = async () => textMemoHex(depositMemo());
    await runOnce(deps);
    assert.deepEqual(calls.assetNotes, [noteFor("tx-late:0")]);
  });

  it("refunds a spent refused deposit to the address in its memo when the transaction still shows the memo", async () => {
    const memo = depositMemo(99);
    const outputs = [shieldedDeposit("tx-nowhere", 100_000_000, 2, memo)];
    const { deps, calls } = fakeFederation({
      outputs,
      confirmations: { "tx-nowhere": 12 },
      transactionMemos: { "tx-nowhere:0": textMemoHex(memo) },
    });

    await runOnce(deps);
    outputs.length = 0;
    await runOnce(deps);

    assert.deepEqual(calls.sendMany.map((send) => send.payments), [[{ address: REFUND, amountZat: 99_980_000n }]]);
    assert.deepInclude(deps.state.rejectedDeposits()[0].refund, { status: "sent" });
  });

  it("waits, rather than refunding, on a deposit whose note was spent before its memo could ever be read", async () => {
    const outputs = [{ ...shieldedDeposit("tx-unread", 100_000_000, 1), memo: MEMO_PLACEHOLDER }];
    const { deps, calls, logs } = fakeFederation({ outputs, confirmations: { "tx-unread": 12 } });

    await runOnce(deps);
    outputs.length = 0;
    await runOnce(deps);

    assert.isEmpty(calls.assetNotes);
    assert.isEmpty(calls.sendMany);
    assert.isEmpty(deps.state.rejectedDeposits());
    assert.deepEqual(deps.state.observedDeposits().map((d) => d.txid), ["tx-unread"], "still owed");
    assert.isTrue(logs.some((message) => message.includes("left the unspent set before its memo could be read")));
  });
});

describe("federation service: refunds", () => {
  const tierMemo = (refundAddress: string | null) => `zpool1:7:${"01".repeat(32)}${refundAddress ? `:${refundAddress}` : ""}`;
  const tierDeposit = (txid: string, valueZat = 100_000_000, refundAddress: string | null = REFUND) =>
    shieldedDeposit(txid, valueZat, 10, tierMemo(refundAddress));

  it("refunds a tier-format deposit shielded, less the network fee, exactly once", async () => {
    const { deps, calls } = fakeFederation({ outputs: [tierDeposit("tx-tier")] });

    await runOnce(deps);
    await runOnce(deps);

    assert.isEmpty(calls.assetNotes);
    assert.deepEqual(calls.sendMany, [
      { from: "u1federation", payments: [{ address: REFUND, amountZat: 99_980_000n }], policy: "FullPrivacy" },
    ]);
    const [record] = deps.state.rejectedDeposits();
    assert.include(record.reason, "tiers no longer exist");
    assert.deepInclude(record.refund, { status: "sent", amountZat: "99980000", zcashTxid: "zcash-tx-for-op-1" });
    assert.notInclude(JSON.stringify(deps.state), REFUND, "the state never stores refund addresses");
  });

  it("refunds a deposit naming a pool asset that doesn't exist, only once it is confirmed", async () => {
    const outputs = [shieldedDeposit("tx-nowhere", 100_000_000, 1, depositMemo(99))];
    const { deps, calls } = fakeFederation({ outputs });

    await runOnce(deps);
    assert.isEmpty(calls.sendMany, "a reorg could still drop it");

    outputs[0] = shieldedDeposit("tx-nowhere", 100_000_000, 10, depositMemo(99));
    await runOnce(deps);
    assert.deepEqual(calls.sendMany[0].payments, [{ address: REFUND, amountZat: 99_980_000n }]);
    assert.include(deps.state.rejectedDeposits()[0].reason, "doesn't exist");
  });

  it("sets a deposit aside for a manual refund when it can't be returned automatically", async () => {
    const { deps, calls, logs } = fakeFederation({
      outputs: [
        tierDeposit("tx-no-address", 100_000_000, null),
        tierDeposit("tx-dust", 15_000),
        tierDeposit("tx-bad-address", 100_000_000, "u1transparentonly"),
      ],
      badAddresses: { u1transparentonly: "unified address has no shielded receiver" },
    });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
    assert.deepEqual(
      deps.state.rejectedDeposits().map((r) => [r.txid, r.refund.status, r.refund.note]),
      [
        ["tx-no-address", "unrefundable", "its memo has no refund address"],
        ["tx-dust", "unrefundable", "it doesn't cover the network fee"],
        ["tx-bad-address", "unrefundable", "refund address rejected: unified address has no shielded receiver"],
      ]
    );
    assert.notInclude(logs.join("\n"), "u1transparentonly", "refund addresses stay out of the logs");
  });

  it("retries a refund Zallet refused, since nothing was sent", async () => {
    const options: FakeOptions = { outputs: [tierDeposit("tx-refused")], refundSendOutcome: "refused" };
    const { deps, calls, logs } = fakeFederation(options);

    await runOnce(deps);

    assert.isEmpty(deps.state.rejectedDeposits(), "a refused send is forgotten, so the deposit re-plans");
    assert.equal(deps.state.refundAttempts({ txid: "tx-refused", outputIndex: 0 }), 1);
    assert.notInclude(logs.join("\n"), REFUND, "Zallet's error text, which echoes the address, is never logged");

    options.refundSendOutcome = undefined;
    await runOnce(deps);

    assert.lengthOf(calls.sendMany, 2);
    assert.equal(deps.state.rejectedDeposits()[0].refund.status, "sent");
  });

  it("stops retrying a refund Zallet keeps refusing, and sets it aside", async () => {
    const state = new FederationState();
    for (let i = 0; i < MAX_REFUND_ATTEMPTS; i++) state.forgetRejected({ txid: "tx-stuck", outputIndex: 0 });
    const { deps, calls } = fakeFederation({ state, outputs: [tierDeposit("tx-stuck")] });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
    assert.equal(deps.state.rejectedDeposits()[0].refund.status, "unrefundable");
  });

  it("sends a refund whose outcome is unknown to review and never sends it again", async () => {
    const { deps, calls, logs } = fakeFederation({ outputs: [tierDeposit("tx-unknown")], refundSendOutcome: "unknown" });

    await runOnce(deps);
    await runOnce(deps);

    assert.lengthOf(calls.sendMany, 1);
    assert.equal(deps.state.rejectedDeposits()[0].refund.status, "needs_review");
    assert.notInclude(logs.join("\n"), REFUND);
  });

  it("puts a refund interrupted mid-send up for review on restart, without re-sending", async () => {
    const state = new FederationState();
    state.recordRejected(
      { txid: "tx-crashed", outputIndex: 0, reason: "its memo names no pool deposit", valueZat: 100_000_000n },
      { status: "sending", amountZat: "99980000" }
    );
    const { deps, calls } = fakeFederation({ state, outputs: [tierDeposit("tx-crashed")] });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
    assert.equal(state.rejectedDeposits()[0].refund.status, "needs_review");
  });
});

describe("federation service: exits", () => {
  it("pays ZEC and SOL exits together, shielded, from the Zcash stock, closes them, then swaps the SOL they delivered", async () => {
    const { deps, calls, logs, closedExits } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      exits: [
        zecExit("alice"),
        zecExit("bob", { amount: 297_000_000n }),
        zecExit("carol", { asset: ASSETS.SOL, amount: 9_500_000n }),
        zecExit("broken", { asset: null, amount: 1n, zcashAddress: "", problem: "destination could not be decrypted" }),
      ],
    });

    await runOnce(deps);

    assert.deepEqual(
      calls.swaps.map(({ asset, amount }) => ({ asset, amount })),
      [{ asset: ASSETS.SOL, amount: 9_500_000n }]
    );
    assert.equal(calls.sequence[calls.sequence.length - 1], "swap", "the SOL is swapped after it arrives");
    assert.deepEqual(calls.sendMany, [
      {
        from: "u1federation",
        payments: [
          { address: "u1alice", amountZat: 98_505_000n },
          { address: "u1bob", amountZat: 295_515_000n },
          { address: "u1carol", amountZat: 945_250n },
        ],
        policy: "FullPrivacy",
      },
    ]);
    assert.sameMembers(closedExits(), ["alice", "bob", "carol"]);
    assert.isTrue(logs.some((message) => message.includes("join-split operation broken can't be settled")));

    await runOnce(deps);
    assert.lengthOf(calls.sendMany, 1, "fulfilled exits are never paid twice");
    assert.lengthOf(calls.swaps, 1);
  });

  it("never spends deposits it owes: an exit waits for Zcash stock, and its own ZEC funds the waiting deposit that pays it", async () => {
    const stock = { solanaZat: 1_000_000n };
    const { deps, calls, logs, closedExits } = fakeFederation({
      outputs: [shieldedDeposit("tx-entry", 100_000_000)],
      exits: [zecExit("exiter")],
      stock,
    });

    await runOnce(deps);

    assert.isEmpty(calls.assetNotes, "no Solana stock for the deposit yet");
    assert.isEmpty(calls.sendMany, "the only ZEC on Zcash is that deposit, which isn't the federation's");
    assert.isTrue(logs.some((message) => message.includes("STOCK LOW: 1 exit(s) waiting for Zcash stock")));

    // The exit's Zolana ZEC reaches the operator's wallet.
    stock.solanaZat += 99_000_000n;
    await runOnce(deps);

    assert.deepEqual(calls.assetNotes.map((d) => d.source), ["tx-entry:0"]);
    assert.deepEqual(calls.sendMany[0].payments, [{ address: "u1exiter", amountZat: 98_505_000n }]);
    assert.deepEqual(closedExits(), ["exiter"]);
  });

  it("counts a stock top-up as the federation's own ZEC, neither funding nor refunding it", async () => {
    const { deps, calls, logs } = fakeFederation({
      outputs: [shieldedDeposit("tx-topup", 500_000_000, 10, STOCK_TOPUP_MEMO)],
      exits: [zecExit("dave")],
    });

    await runOnce(deps);

    assert.isEmpty(calls.assetNotes);
    assert.isEmpty(deps.state.rejectedDeposits());
    assert.deepEqual(calls.sendMany.map((send) => send.payments[0].address), ["u1dave"]);
    assert.isTrue(logs.some((message) => message.includes("stock top-up of 500000000 zat")));
  });

  it("retries a payout Zallet refused, since nothing was sent", async () => {
    const options: FakeOptions = { outputs: [stockNote(1_000_000_000)], exits: [zecExit("erin")], payoutSendOutcome: "refused" };
    const { deps, calls, logs, closedExits } = fakeFederation(options);

    await runOnce(deps);

    assert.isEmpty(deps.state.exitPayouts());
    assert.isEmpty(closedExits());
    assert.notInclude(logs.join("\n"), "u1erin", "Zallet's error text, which echoes the address, is never logged");

    options.payoutSendOutcome = undefined;
    await runOnce(deps);

    assert.lengthOf(calls.sendMany, 2);
    assert.deepEqual(closedExits(), ["erin"]);
  });

  it("sends a payout whose outcome is unknown to review, never pays it again, and keeps its amount back", async () => {
    const exits = [zecExit("frank")];
    const { deps, calls, logs } = fakeFederation({ outputs: [stockNote(150_000_000)], exits, payoutSendOutcome: "unknown" });

    await runOnce(deps);
    exits.push(zecExit("grace"));
    await runOnce(deps);

    assert.lengthOf(calls.sendMany, 1);
    assert.equal(deps.state.exitPayouts()[0].status, "needs_review");
    assert.isTrue(
      logs.some((message) => message.includes("1 exit(s) waiting for Zcash stock")),
      "the unresolved payout's 0.985 ZEC stays reserved, so the next exit can't be paid from the 1.5 ZEC"
    );
    assert.notInclude(logs.join("\n"), "u1frank");
  });

  it("puts a payout interrupted mid-send up for review on restart, without paying it again", async () => {
    const state = new FederationState();
    state.startExitPayout({ payouts: [{ id: "henry", payoutZat: "98505000", feeBps: 50 }], belowAnonymityFloor: false });
    const { deps, calls, closedExits } = fakeFederation({ state, outputs: [stockNote(1_000_000_000)], exits: [zecExit("henry")] });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
    assert.isEmpty(closedExits(), "its operation stays open for a person");
    assert.equal(state.exitPayouts()[0].status, "needs_review");
  });

  it("finishes a payout an older state file left at \"paid\", and closes its exit without paying again", async () => {
    const state = new FederationState();
    const record = state.startExitPayout({ payouts: [{ id: "jack", payoutZat: "98505000", feeBps: 50 }], belowAnonymityFloor: false });
    state.updateExitPayout(record.id, { status: "paid", zcashTxids: ["zcash-tx"] });
    const { deps, calls, closedExits } = fakeFederation({ state, exits: [zecExit("jack")] });

    await runOnce(deps);

    assert.equal(state.exitPayouts()[0].status, "done");
    assert.deepEqual(closedExits(), ["jack"]);
    assert.isEmpty(calls.sendMany);
  });

  it("holds a lone exit below the anonymity floor, then pays once enough arrive", async () => {
    const exits = [zecExit("lonely")];
    const { deps, calls, closedExits } = fakeFederation({ outputs: [stockNote(1_000_000_000)], exits, config: { minExitBatchSize: 2 } });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany, "no Zcash payout that could be tied to the one request");
    assert.isEmpty(closedExits(), "a held exit's operation stays open");
    assert.isEmpty(deps.state.exitPayouts(), "holding records nothing — it re-plans from chain state");

    exits.push(zecExit("second", { requestedAt: REQUESTED_AT + 30 }));
    await runOnce(deps);

    assert.deepEqual(calls.sendMany[0].payments.map((p) => p.address), ["u1lonely", "u1second"]);
    assert.sameMembers(closedExits(), ["lonely", "second"]);
  });

  it("pays a held exit once it has waited out the hold timeout, and logs it", async () => {
    const { deps, logs, closedExits } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      exits: [zecExit("waited")],
      config: { minExitBatchSize: 3, maxExitHoldSeconds: 86_400 },
      now: () => (REQUESTED_AT + 86_400) * 1000,
    });

    await runOnce(deps);

    assert.deepEqual(closedExits(), ["waited"], "exiting funds are never stranded waiting for volume");
    assert.isTrue(logs.some((message) => message.includes("below the anonymity floor")));
  });

  it("sets aside an exit whose payout address can't be paid, and pays the rest", async () => {
    const { deps, calls, logs, closedExits } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      exits: [zecExit("good-a"), zecExit("bad", { zcashAddress: "u1transparentonly" }), zecExit("good-b")],
      badAddresses: { u1transparentonly: "unified address has no shielded receiver" },
    });

    await runOnce(deps);

    assert.deepEqual(calls.sendMany[0].payments.map((p) => p.address), ["u1good-a", "u1good-b"]);
    assert.isEmpty(closedExits(), "the bad exit's operation stays open for review, and holds its asset's closes");
    assert.isTrue(logs.some((message) => message.includes("exit bad") && message.includes("no shielded receiver")));
    assert.notInclude(logs.join("\n"), "u1transparentonly", "payout addresses stay out of the logs");
  });

  it("does not let an unpayable exit count toward the anonymity floor", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      exits: [zecExit("good-a"), zecExit("good-b"), zecExit("bad", { zcashAddress: "u1garbage" })],
      badAddresses: { u1garbage: "not a valid Zcash address" },
      config: { minExitBatchSize: 3 },
    });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
  });
});

describe("federation service: oracle bounds and the USDC buffer", () => {
  it("leaves SOL and USDC exits waiting while no trustworthy price is available", async () => {
    const { deps, calls, logs } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      exits: [zecExit("omar", { asset: ASSETS.USDC, amount: 50_000_000n }), zecExit("pia")],
      pricesUnavailable: true,
    });

    await runOnce(deps);

    assert.isEmpty(calls.swaps);
    assert.isTrue(logs.some((message) => message.includes("1 USDC exit(s) wait for a price: price is 300s old")));
    assert.deepEqual(calls.sendMany[0].payments.map((p) => p.address), ["u1pia"], "a ZEC exit needs no price and is paid");
  });

  it("buys Zolana ZEC with the USDC buffer when the Solana stock runs low, at no more than the oracle bound, and spaces buys apart", async () => {
    let clock = NOW_MS;
    const { deps, calls, logs, stock, usdc } = fakeFederation({
      stock: { solanaZat: 400_000_000n },
      usdc: { balance: 10_000_000_000n },
      now: () => clock,
      config: { buffer: BUFFER },
    });

    await runOnce(deps);

    // 3 ZEC (the cap) at $1,000 with the 2% bound: at most 3,060 USDC.
    assert.deepEqual(calls.buys, [{ zat: 300_000_000n, maxUsdcIn: 3_060_000_000n }]);
    assert.equal(stock.solanaZat, 700_000_000n);
    assert.equal(usdc.balance, 7_000_000_000n);
    assert.deepInclude(deps.state.bufferTrades()[0], { status: "done", receivedZat: "300000000", spentUsdc: "3000000000" });

    stock.solanaZat = 100_000_000n;
    clock += 5 * MINUTE_MS;
    await runOnce(deps);
    assert.lengthOf(calls.buys, 1);
    assert.isTrue(logs.some((message) => message.includes("buffer buy waits: the last buy started 300s ago")));

    clock += 5 * MINUTE_MS;
    await runOnce(deps);
    assert.lengthOf(calls.buys, 2);
  });

  it("retries a buy that was never sent, and sends one whose outcome is unknown to review while still spacing buys", async () => {
    let clock = NOW_MS;
    const options: FakeOptions = {
      stock: { solanaZat: 400_000_000n },
      usdc: { balance: 10_000_000_000n },
      now: () => clock,
      buyOutcome: "not_sent",
      config: { buffer: BUFFER },
    };
    const { deps, calls } = fakeFederation(options);

    await runOnce(deps);
    assert.isEmpty(deps.state.bufferTrades(), "a buy that sent nothing isn't recorded, so it doesn't delay the next");

    options.buyOutcome = "unknown";
    await runOnce(deps);
    assert.lengthOf(calls.buys, 2);
    assert.equal(deps.state.bufferTrades()[0].status, "needs_review");

    options.buyOutcome = undefined;
    clock += MINUTE_MS;
    await runOnce(deps);
    assert.lengthOf(calls.buys, 2, "the unresolved buy still counts toward the spacing");
  });

  it("puts a buy interrupted mid-trade up for review on restart", async () => {
    const state = new FederationState();
    state.startBufferTrade({ zat: "100000000", maxUsdcIn: "1020000000", startedAtMs: NOW_MS - 3_600_000 });
    const { deps, calls } = fakeFederation({ state, config: { buffer: BUFFER } });

    await runOnce(deps);

    assert.equal(state.bufferTrades()[0].status, "needs_review");
    assert.isEmpty(calls.buys, "the Solana stock is above its low mark");
  });
});

describe("federation service: confirmations across NU7", () => {
  // MIN_CONFIRMATIONS 3 is 225 s of 75 s blocks: nine 25 s blocks after NU7.
  const NU7 = { nu7ActivationHeight: 1_000 };

  const run = async (chainHeight: number | "fails", confirmations: number) => {
    const { deps, calls } = fakeFederation({
      outputs: [shieldedDeposit("tx-nu7", 100_000_000, confirmations)],
      confirmations: { "tx-nu7": confirmations },
      chainHeight,
      config: NU7,
    });
    const published: any[] = [];
    deps.publishStatus = (status) => published.push(status);
    await runOnce(deps);
    return { funded: calls.assetNotes.length > 0, status: published[0] };
  };

  it("counts 75 s blocks until the block after the tip is NU7's", async () => {
    const before = await run(998, 3);
    assert.isTrue(before.funded);
    assert.deepInclude(before.status, { minConfirmations: 3, blockSeconds: 75 });
  });

  it("after NU7, holds a deposit to as many 25 s blocks as cover the same time", async () => {
    const short = await run(999, 8);
    assert.isFalse(short.funded, "8 blocks of 25 s is 200 s, under the 225 s target");
    assert.deepInclude(short.status, { minConfirmations: 9, blockSeconds: 25 });
    assert.isTrue((await run(1_200, 9)).funded);
  });

  it("asks for NU7's count when the tip can't be read", async () => {
    const unread = await run("fails", 3);
    assert.isFalse(unread.funded);
    assert.deepInclude(unread.status, { minConfirmations: 9, blockSeconds: 25 });
  });

  it("leaves the count alone while NU7 has no height", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [shieldedDeposit("tx-plain", 100_000_000, 3)],
      confirmations: { "tx-plain": 3 },
      chainHeight: 5_000,
    });
    await runOnce(deps);
    assert.lengthOf(calls.assetNotes, 1);
  });
});

describe("federation service: published status", () => {
  it("publishes each run's fees and coarse stock", async () => {
    const { deps } = fakeFederation({ outputs: [stockNote(2_345_000_000)], stock: { solanaZat: 700_000_000n } });
    const published: any[] = [];
    deps.publishStatus = (status) => published.push(status);

    await runOnce(deps);

    assert.lengthOf(published, 1);
    assert.deepInclude(published[0], {
      updatedAt: NOW_MS / 1000,
      zcashDepositAddress: "u1federation",
      minConfirmations: 3,
      blockSeconds: 75,
      entry: { feeBps: 50 },
      exit: { feeBps: 50 },
      stock: { solanaZat: "700000000", zcashAtLeastZat: "2000000000" },
    });
  });

  it("doesn't reveal a scheduled note before it is made: neither the fee nor the published stock moves", async () => {
    const outputs = [stockNote(150_000_000), shieldedDeposit("tx-delayed", 100_000_000)];
    let clock = NOW_MS;
    const { deps, calls } = fakeFederation({
      outputs,
      stock: { solanaZat: 150_000_000n },
      now: () => clock,
      randomInt: () => 600,
      config: {
        maxInsertDelaySeconds: 600,
        fees: { baseFeeBps: 50, maxAdjustBps: 75, stepBps: 25, minFeeBps: -25, targetSolanaShare: 0.5, graceMs: 10 * MINUTE_MS },
      },
    });
    const published: any[] = [];
    deps.publishStatus = (status) => published.push(status);

    await runOnce(deps);
    clock += MINUTE_MS;
    await runOnce(deps);

    assert.isEmpty(calls.assetNotes, "still inside its delay");
    assert.lengthOf(deps.state.feeLevels(), 1, "the fee level never changed");
    assert.deepEqual(
      published.map((status) => [status.entry.feeBps, status.stock.solanaZat, status.stock.zcashAtLeastZat]),
      [
        [50, "150000000", "0"],
        [50, "150000000", "0"],
      ]
    );
  });

  it("doesn't reveal a refund: the fee and the published stock hold while its change waits to be mined", async () => {
    const outputs: UnspentOutput[] = [stockNote(150_000_000), shieldedDeposit("tx-refused", 100_000_000, 10, depositMemo(99))];
    const pendingChange: Record<string, bigint> = {};
    const { deps, calls } = fakeFederation({
      outputs,
      pendingChange,
      stock: { solanaZat: 150_000_000n },
      config: {
        fees: { baseFeeBps: 50, maxAdjustBps: 75, stepBps: 25, minFeeBps: -25, targetSolanaShare: 0.5, graceMs: 10 * MINUTE_MS },
        zcashStockBucketZat: 1_000_000n,
      },
    });
    const sendMany = deps.zcash.sendMany;
    deps.zcash.sendMany = async (from, payments, policy) => {
      const operationId = await sendMany(from, payments, policy);
      outputs.splice(outputs.findIndex((output) => output.txid === "stock-150000000"), 1);
      pendingChange[`zcash-tx-for-${operationId}`] = 150_000_000n - payments[0].amountZat - 20_000n;
      return operationId;
    };
    const published: any[] = [];
    deps.publishStatus = (status) => published.push(status);

    await runOnce(deps);
    assert.lengthOf(calls.sendMany, 1, "the deposit naming no pool asset is refunded");
    await runOnce(deps);

    const [txid] = deps.state.unminedSends();
    outputs.push({ ...stockNote(Number(pendingChange[txid])), txid, confirmations: 1 });
    delete pendingChange[txid];
    await runOnce(deps);

    assert.lengthOf(deps.state.feeLevels(), 1, "the fee level never changed");
    assert.deepEqual(
      published.map((status) => [status.entry.feeBps, status.stock.zcashAtLeastZat]),
      [
        [50, "150000000"],
        [50, "150000000"],
        [50, "150000000"],
      ]
    );
    assert.isEmpty(deps.state.unminedSends(), "a mined send is no longer tracked");
  });

  it("keeps running when publishing fails", async () => {
    const { deps, calls, logs } = fakeFederation({ outputs: [shieldedDeposit("tx-a", 100_000_000)] });
    deps.publishStatus = () => {
      throw new Error("disk full");
    };

    await runOnce(deps);

    assert.deepEqual(calls.assetNotes.map((d) => d.source), ["tx-a:0"]);
    assert.isTrue(logs.some((message) => message.includes("publishing the federation status failed: disk full")));
  });
});

describe("federation service: direction-based fees", () => {
  it("raises the entry fee as the Solana stock runs short, honoring the old fee within the grace period", async () => {
    const outputs = [stockNote(2_000_000_000)];
    const stock = { solanaZat: 2_000_000_000n };
    let clock = NOW_MS;
    const { deps, calls, logs } = fakeFederation({
      outputs,
      stock,
      now: () => clock,
      config: {
        fees: { baseFeeBps: 50, maxAdjustBps: 75, stepBps: 25, minFeeBps: -25, targetSolanaShare: 0.5, graceMs: 10 * MINUTE_MS },
      },
    });

    await runOnce(deps);
    assert.isTrue(logs.some((message) => message.startsWith("fees now entry 50 bps, exit 50 bps")));

    // Solana stock falls to 0.3 ZEC against 20 ZEC on Zcash.
    stock.solanaZat = 300_000_000n;
    clock += 20 * MINUTE_MS;
    outputs.push(shieldedDeposit("tx-old-fee", 100_000_000));
    await runOnce(deps);
    assert.isTrue(logs.some((message) => message.startsWith("fees now entry 100 bps, exit 0 bps")));
    assert.deepEqual(calls.assetNotes.map((d) => d.source), ["tx-old-fee:0"], "sent within the grace period");

    // Twenty minutes later the old fee has expired: a deposit first seen now pays the new one.
    clock += 20 * MINUTE_MS;
    outputs.push(shieldedDeposit("tx-new-fee", 100_000_000));
    await runOnce(deps);

    assert.deepEqual(
      calls.assetNotes.map((d) => [d.source, d.amount]),
      [
        ["tx-old-fee:0", 99_500_000n],
        ["tx-new-fee:0", 99_000_000n],
      ]
    );
    assert.isEmpty(calls.sendMany, "nothing is refunded for paying a different fee");
  });

  it("gives exits the rebate while Zcash stock is plentiful", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(2_000_000_000)],
      stock: { solanaZat: 0n },
      exits: [zecExit("mia")],
      config: {
        fees: { baseFeeBps: 50, maxAdjustBps: 75, stepBps: 25, minFeeBps: -25, targetSolanaShare: 0.5, graceMs: 10 * MINUTE_MS },
      },
    });

    await runOnce(deps);

    // All free stock is on Zcash: exits refill Solana, so they earn -0.25%.
    assert.deepEqual(calls.sendMany[0].payments, [{ address: "u1mia", amountZat: 99_247_500n }]);
    assert.equal(deps.state.exitPayouts()[0].payouts[0].feeBps, -25);
  });
});

describe("federation service: exits from phase-2 assets", () => {
  const joinSplitExit = (id: string, asset: Asset, assetId: number, owed: bigint): UnsettledJoinSplitOp => ({
    id,
    assetId,
    asset,
    owed,
    feeZat: OP_FEE,
    createdAt: REQUESTED_AT,
    action: "ExitToZcash",
    zcashAddress: `u1${id}`,
  });

  it("pays a ZEC asset's exit from the Zcash stock, then closes it — no swap", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [joinSplitExit("zoe", ASSETS.ZEC, 40, 50_000_000n)],
    });

    await runOnce(deps);

    assert.deepEqual(calls.sequence, ["pay", "settle"]);
    assert.equal(calls.sendMany[0].payments[0].address, "u1zoe");
    assert.equal(calls.sendMany[0].payments[0].amountZat, ((50_000_000n - OP_FEE) * 9_950n) / 10_000n);
    assert.deepEqual(calls.settlements[0].opIds, ["zoe"]);
    assert.equal(calls.settlements[0].operatorZat, 50_000_000n, "the whole owed reimburses the stock");
    assert.isEmpty(calls.swaps);
  });

  it("pays a SOL asset's exit in ZEC at the oracle, then swaps the SOL the settlement delivered", async () => {
    const owed = 2_000_000_000n; // 2 SOL
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [joinSplitExit("sol-exiter", ASSETS.SOL, 41, owed)],
    });

    await runOnce(deps);

    assert.deepEqual(calls.sequence, ["pay", "settle", "swap"]);
    // SOL and ZEC both at $1,000: a lamport (1e-9) is a tenth of a zat (1e-8).
    const oracleValue = (owed - OP_FEE) / 10n;
    assert.equal(calls.sendMany[0].payments[0].amountZat, (oracleValue * 9_950n) / 10_000n);
    const [settlement] = deps.state.settlements();
    assert.equal(settlement.asset, ASSETS.SOL);
    assert.equal(settlement.proceedsSwap?.status, "swapped");
    assert.deepEqual(calls.swaps.map((swap) => [swap.asset, swap.amount]), [[ASSETS.SOL, owed]]);

    await runOnce(deps);
    assert.lengthOf(calls.sendMany, 1, "paid once");
    assert.lengthOf(calls.swaps, 1, "swapped once");
  });

  const cover = (id: string, asset: Asset | null, assetId: number, owed: bigint, createdAt = REQUESTED_AT): UnsettledJoinSplitOp => ({
    id,
    assetId,
    asset,
    owed,
    feeZat: OP_FEE,
    createdAt,
    action: "Cover",
  });

  it("closes the relayer's cover into the operator lump and pays no ZEC for it", async () => {
    const owed = 5_000_000_000n; // 5 SOL
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [cover("cover", ASSETS.SOL, 41, owed)],
    });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany, "nobody is owed ZEC");
    assert.deepEqual(calls.settlements[0].opIds, ["cover"]);
    assert.isEmpty(calls.settlements[0].payouts);
    assert.equal(calls.settlements[0].operatorZat, owed, "into the lump, exactly as an exit's value goes");
    assert.deepEqual(calls.swaps.map((swap) => [swap.asset, swap.amount]), [[ASSETS.SOL, owed]], "and swapped with it");
  });

  it("closes an exit and a cover at the same age, not the cover at once", async () => {
    let clock = (REQUESTED_AT + 60) * 1000;
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [joinSplitExit("real", ASSETS.ZEC, 40, 50_000_000n), cover("cover", ASSETS.ZEC, 40, 50_000_000n)],
      config: { exitSettleDelaySeconds: 600 },
      now: () => clock,
    });

    await runOnce(deps);
    assert.lengthOf(calls.sendMany, 1, "the exit's ZEC goes out on time");
    assert.isEmpty(calls.settlements, "but neither record closes before the delay");

    clock = (REQUESTED_AT + 600) * 1000;
    await runOnce(deps);
    assert.lengthOf(calls.settlements, 1);
    assert.sameMembers(calls.settlements[0].opIds, ["real", "cover"], "one batch, both together");
  });

  it("holds every exit-shaped operation on an asset while one of its exits is unpaid — only that asset's", async () => {
    const withdrawal: UnsettledJoinSplitOp = {
      id: "withdrawal",
      assetId: 43,
      asset: ASSETS.ZEC,
      owed: 50_000_000n,
      feeZat: OP_FEE,
      createdAt: REQUESTED_AT,
      action: "WithdrawToSolana",
      recipient: "So11111111111111111111111111111111111111112",
    };
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [
        // Never paid: its mint can't be priced.
        { ...joinSplitExit("stuck", ASSETS.ZEC, 43, 50_000_000n), asset: null },
        cover("same-asset", ASSETS.ZEC, 43, 10_000_000n),
        cover("other-asset", ASSETS.ZEC, 40, 10_000_000n),
        withdrawal,
      ],
    });

    await runOnce(deps);

    const closed = calls.settlements.flatMap((batch) => batch.opIds);
    assert.sameMembers(closed, ["other-asset", "withdrawal"], "a withdrawal's payout is public anyway; another asset isn't involved");
  });

  it("leaves an exit on a mint it can't price for review, paying nothing", async () => {
    const { deps, calls, logs } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [{ ...joinSplitExit("mystery", ASSETS.ZEC, 43, 50_000_000n), asset: null }],
    });

    await runOnce(deps);

    assert.isEmpty(calls.sendMany);
    assert.isEmpty(calls.settlements, "an exit is never closed before it is paid");
    assert.isTrue(logs.some((message) => message.includes("exit mystery can't be processed: unsupported asset")));
  });
});

describe("federation service: SOL and USDC exits", () => {
  const USDC_OWED = 100_000_000n; // 100 USDC
  const usdcExitOp = (id: string): UnsettledJoinSplitOp => ({
    id,
    assetId: USDC_ASSET,
    asset: ASSETS.USDC,
    owed: USDC_OWED,
    feeZat: OP_FEE,
    createdAt: REQUESTED_AT,
    action: "ExitToZcash",
    zcashAddress: `u1${id}`,
  });

  it("pays at the oracle price before the USDC arrives, then swaps the USDC the settlement delivered", async () => {
    const { deps, calls, stock, usdc } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [usdcExitOp("rosa")],
      usdcTracked: true,
    });
    const stockBefore = stock.solanaZat;

    await runOnce(deps);

    assert.deepEqual(calls.sequence, ["pay", "settle", "swap"]);
    // 99 USDC after the relayer's fee, at $1 against ZEC at $1,000, less the 0.5% exit fee.
    const oracleValue = 9_900_000n;
    assert.equal(calls.sendMany[0].payments[0].amountZat, (oracleValue * 9_950n) / 10_000n);
    assert.equal(deps.state.exitPayouts()[0].status, "done");

    const [settlement] = deps.state.settlements();
    assert.equal(settlement.asset, ASSETS.USDC);
    assert.equal(settlement.operatorZat, USDC_OWED.toString(), "the whole owed amount comes back to the federation");
    assert.deepEqual(calls.swaps, [{ asset: ASSETS.USDC, amount: USDC_OWED, minZatOut: 9_800_000n }]);
    assert.equal(settlement.proceedsSwap?.status, "swapped");
    assert.equal(settlement.proceedsSwap?.receivedZat, "10000000");
    assert.equal(usdc.balance, 0n);
    assert.equal(stock.solanaZat, stockBefore + 10_000_000n, "the swap refills the Solana stock");

    await runOnce(deps);
    assert.lengthOf(calls.swaps, 1, "a settlement's proceeds are swapped once");
  });

  it("waits while the oracle has no price, paying and closing nothing", async () => {
    const options: FakeOptions = {
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [usdcExitOp("sami")],
      usdcTracked: true,
      pricesUnavailable: true,
    };
    const { deps, calls, logs } = fakeFederation(options);

    await runOnce(deps);

    assert.deepEqual(calls.sequence, []);
    assert.isTrue(logs.some((message) => message.includes("1 USDC exit(s) wait for a price")));

    delete options.pricesUnavailable;
    await runOnce(deps);
    assert.deepEqual(calls.sequence, ["pay", "settle", "swap"]);
  });

  it("keeps a proceeds swap that wasn't sent due, and sends it on a later run", async () => {
    const options: FakeOptions = {
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [usdcExitOp("tomas")],
      usdcTracked: true,
      swapOutcome: "not_sent",
    };
    const { deps, calls, logs } = fakeFederation(options);

    await runOnce(deps);
    assert.equal(deps.state.settlements()[0].proceedsSwap?.status, "due");
    assert.isTrue(logs.some((message) => message.includes("USDC swap not sent, retrying next run")));

    delete options.swapOutcome;
    await runOnce(deps);
    assert.lengthOf(calls.swaps, 2);
    assert.equal(deps.state.settlements()[0].proceedsSwap?.status, "swapped");
    assert.lengthOf(calls.sendMany, 1, "the user was paid once");
  });

  it("sends a proceeds swap whose outcome is unknown to review, and never sends it again", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [usdcExitOp("uma")],
      usdcTracked: true,
      swapOutcome: "unknown",
    });

    await runOnce(deps);
    await runOnce(deps);

    assert.lengthOf(calls.swaps, 1);
    assert.equal(deps.state.settlements()[0].proceedsSwap?.status, "needs_review");
  });

  it("sends a proceeds swap interrupted mid-send to review on restart", async () => {
    const state = new FederationState();
    const record = state.startSettlement({
      assetId: USDC_ASSET,
      opIds: ["vera"],
      payouts: [],
      totalZat: "0",
      operatorZat: USDC_OWED.toString(),
      asset: ASSETS.USDC,
    });
    state.updateSettlement(record.id, { status: "done", proceedsSwap: { status: "swapping" } });
    const { deps, calls, logs } = fakeFederation({ state });

    await runOnce(deps);

    assert.deepEqual(calls.swaps, []);
    assert.equal(state.settlements()[0].proceedsSwap?.status, "needs_review");
    assert.isTrue(logs.some((message) => message.includes("proceeds swap needs review: interrupted while swapping")));
  });

  it("never lets the buffer spend USDC a settlement delivered and hasn't swapped yet", async () => {
    const state = new FederationState();
    const record = state.startSettlement({
      assetId: USDC_ASSET,
      opIds: ["wes"],
      payouts: [],
      totalZat: "0",
      operatorZat: "1500000000",
      asset: ASSETS.USDC,
    });
    // Its outcome is unknown, so the 1,500 USDC may still be in the wallet.
    state.updateSettlement(record.id, { status: "done", proceedsSwap: { status: "needs_review" } });
    const { deps, calls } = fakeFederation({
      state,
      stock: { solanaZat: 0n },
      usdc: { balance: 2_000_000_000n },
      config: { buffer: BUFFER },
    });

    await runOnce(deps);

    assert.lengthOf(calls.buys, 1);
    assert.equal(calls.buys[0].zat, 49_019_607n, "only what the other 500 USDC buys at the worst allowed price");
  });

});

describe("federation service: Zcash deposits into the hidden-value pool (zpool2)", () => {
  const notePubkey = Buffer.alloc(32, 0x11);
  const viewPubkey = Buffer.alloc(32, 0x22);
  const assetMemo = encodeAssetDepositMemo({ assetId: 40, notePubkey, viewPubkey });
  const assetDeposit = (txid: string, valueZat: number, confirmations = 10) =>
    shieldedDeposit(txid, valueZat, confirmations, assetMemo);

  it("★ funds a note of any amount, less the entry fee, for the address in the memo — never refunding it", async () => {
    const { deps, calls } = fakeFederation({ outputs: [assetDeposit("tx-asset", 10_000_000)] });
    await runOnce(deps);
    assert.deepEqual(calls.assetNotes, [
      { assetId: 40, notePubkey: notePubkey.toString("hex"), amount: 10_000_000n - 50_000n, source: "tx-asset:0" },
    ]);
    assert.isEmpty(calls.sendMany, "★ not refunded as an unreadable memo (what happened before)");
    await runOnce(deps);
    assert.lengthOf(calls.assetNotes, 1, "exactly once");
  });

  it("sets aside one too small to fund a note, once, instead of skipping it on every run", async () => {
    const { deps, calls } = fakeFederation({ outputs: [assetDeposit("tx-nothing", 0)] });
    await runOnce(deps);
    await runOnce(deps);
    assert.isEmpty(calls.assetNotes);
    assert.isEmpty(calls.sendMany);
    const rejected = deps.state.rejectedDeposits();
    assert.lengthOf(rejected, 1, "decided once");
    assert.include(rejected[0].reason, "too small to fund a note");
    assert.deepInclude(rejected[0].refund, { status: "unrefundable" });
  });

  describe("into the SOL and USDC pools: the private way in", () => {
    const POOL = { 40: ASSETS.ZEC, 41: ASSETS.SOL, 42: ASSETS.USDC } as Record<number, Asset>;
    const memoFor = (assetId: number, refundAddress?: string) =>
      encodeAssetDepositMemo({ assetId, notePubkey, viewPubkey, ...(refundAddress ? { refundAddress } : {}) });
    const deposit = (txid: string, memo: string, confirmations = 10) => shieldedDeposit(txid, 10_000_000, confirmations, memo);
    const AFTER_FEE = 10_000_000n - 50_000n;

    it("★ funds a SOL note at the oracle price, bought with Zolana ZEC — never zatoshis counted as lamports", async () => {
      const { deps, calls } = fakeFederation({ outputs: [deposit("tx-sol", memoFor(41, REFUND))], poolAssets: POOL });
      await runOnce(deps);
      // SOL and ZEC both at $1,000: a zatoshi is ten lamports.
      const lamports = AFTER_FEE * 10n;
      assert.deepEqual(calls.assetBuys, [{ asset: ASSETS.SOL, amount: lamports, maxZatIn: (AFTER_FEE * 102n) / 100n }], "within the oracle bound");
      assert.deepEqual(
        calls.refundNotes.map((note) => [note.assetId, note.notePubkey, note.amount]),
        [[41, notePubkey.toString("hex"), lamports]],
        "the note in SOL, for the address in the memo"
      );
      assert.isEmpty(calls.assetNotes, "not a ZEC note");
      assert.isEmpty(calls.sendMany, "not refunded");
      const [record] = deps.state.openAssetDeposits().length ? deps.state.openAssetDeposits() : [undefined];
      assert.isUndefined(record, "done");

      await runOnce(deps);
      assert.lengthOf(calls.assetBuys, 1, "bought once");
      assert.lengthOf(calls.refundNotes, 1, "made once");
    });

    it("funds a USDC note the same way", async () => {
      const { deps, calls } = fakeFederation({ outputs: [deposit("tx-usdc", memoFor(42))], poolAssets: POOL });
      await runOnce(deps);
      // A zatoshi ($0.00001) is ten USDC base units ($0.000001 each).
      assert.deepEqual(calls.refundNotes.map((note) => [note.assetId, note.amount]), [[42, AFTER_FEE * 10n]]);
    });

    it("waits out its random delay, holding back the most its buy can cost from the stock", async () => {
      let clock = NOW_MS;
      const { deps, calls, stock } = fakeFederation({
        outputs: [deposit("tx-later", memoFor(41))],
        poolAssets: POOL,
        stock: { solanaZat: (AFTER_FEE * 102n) / 100n + 1n },
        config: { maxInsertDelaySeconds: 600 },
        randomInt: () => 120,
        now: () => clock,
      });
      await runOnce(deps);
      assert.isEmpty(calls.assetBuys, "not before its delay");
      assert.equal(deps.state.openAssetDeposits()[0].asset, ASSETS.SOL);
      stock.solanaZat = 0n + (AFTER_FEE * 102n) / 100n; // what is free is exactly what it reserved
      clock = NOW_MS + 120_000;
      await runOnce(deps);
      assert.lengthOf(calls.refundNotes, 1);
    });

    it("waits for a price, rather than guessing or refunding", async () => {
      const options = { outputs: [deposit("tx-noprice", memoFor(41))], poolAssets: POOL, pricesUnavailable: true };
      const { deps, calls, logs } = fakeFederation(options);
      await runOnce(deps);
      assert.isEmpty(calls.assetBuys);
      assert.isEmpty(calls.sendMany);
      assert.isEmpty(deps.state.openAssetDeposits(), "nothing fixed without a price");
      assert.isTrue(logs.some((m) => m.includes("waits for a SOL price")));
    });

    it("waits for stock it can buy with", async () => {
      const { deps, calls, logs } = fakeFederation({ outputs: [deposit("tx-poor", memoFor(41))], poolAssets: POOL, stock: { solanaZat: 1_000n } });
      await runOnce(deps);
      assert.isEmpty(calls.assetBuys);
      assert.isTrue(logs.some((m) => m.includes("waits for Solana stock")));
    });

    it("retries a buy that certainly wasn't sent; one whose outcome is unknown waits for a person, never bought again", async () => {
      const { deps, calls } = fakeFederation({ outputs: [deposit("tx-flaky", memoFor(41))], poolAssets: POOL });
      let outcome: "not_sent" | "unknown" = "not_sent";
      deps.solana.buyAssetWithZec = async (asset, amount, maxZatIn) => {
        calls.assetBuys.push({ asset, amount, maxZatIn });
        if (outcome === "not_sent") throw new SwapNotSentError("quote past the oracle bound");
        throw new Error("block height exceeded while confirming");
      };
      await runOnce(deps);
      assert.equal(deps.state.openAssetDeposits()[0].status, "scheduled", "back a step");
      outcome = "unknown";
      await runOnce(deps);
      assert.equal(deps.state.openAssetDeposits()[0].status, "needs_review");
      await runOnce(deps);
      assert.lengthOf(calls.assetBuys, 2, "never a third time");
      assert.isEmpty(calls.refundNotes, "and no note from a buy nobody can vouch for");
    });

    it("sends a deposit interrupted while buying to review", async () => {
      const state = new FederationState();
      const record = state.startAssetDeposit({
        txid: "tx-crash",
        outputIndex: 0,
        assetId: 41,
        notePubkey: notePubkey.toString("hex"),
        viewPubkey: viewPubkey.toString("hex"),
        amountZat: AFTER_FEE.toString(),
        receivedZat: "10000000",
        feeBps: 50,
        insertAfterMs: NOW_MS,
        asset: ASSETS.SOL,
        assetAmount: (AFTER_FEE * 10n).toString(),
        maxZatIn: ((AFTER_FEE * 102n) / 100n).toString(),
      });
      state.updateAssetDeposit(record.id, { status: "buying" });
      const { deps, calls } = fakeFederation({ state, poolAssets: POOL });
      await runOnce(deps);
      assert.equal(state.openAssetDeposits()[0].status, "needs_review");
      assert.isEmpty(calls.assetBuys);
    });

    it("refunds one for an asset that doesn't exist — after its confirmations, so a reorg can't make it pay out what never arrived", async () => {
      const outputs = [deposit("tx-none", memoFor(99, REFUND), 2)];
      const { deps, calls } = fakeFederation({ outputs, poolAssets: POOL });
      await runOnce(deps);
      assert.isEmpty(calls.sendMany, "not yet");
      outputs[0] = deposit("tx-none", memoFor(99, REFUND), 10);
      await runOnce(deps);
      assert.isEmpty(calls.assetNotes);
      assert.deepEqual(calls.sendMany[0].payments, [{ address: REFUND, amountZat: 10_000_000n - 20_000n }]);
      assert.include(deps.state.rejectedDeposits()[0].reason, "doesn't exist");
    });

    it("sets one with no refund address aside for a person, crediting nothing", async () => {
      const { deps, calls } = fakeFederation({ outputs: [deposit("tx-lost", memoFor(99))], poolAssets: POOL });
      await runOnce(deps);
      assert.isEmpty(calls.assetNotes);
      assert.isEmpty(calls.sendMany);
      assert.deepInclude(deps.state.rejectedDeposits()[0].refund, { status: "unrefundable" });
    });

    it("still funds the ZEC asset from the stock, with no buy", async () => {
      const { deps, calls } = fakeFederation({ outputs: [deposit("tx-zec", memoFor(40))], poolAssets: POOL });
      await runOnce(deps);
      assert.lengthOf(calls.assetNotes, 1);
      assert.isEmpty(calls.assetBuys);
      assert.isEmpty(calls.sendMany);
    });
  });

  it("waits for confirmations, then for its random delay, before the note appears", async () => {
    const outputs = [assetDeposit("tx-slow", 5_000_000, 1)];
    let clock = NOW_MS;
    const { deps, calls, logs } = fakeFederation({
      outputs,
      now: () => clock,
      randomInt: () => 120,
      config: { maxInsertDelaySeconds: 600 },
    });
    await runOnce(deps);
    assert.isEmpty(calls.assetNotes, "not before its confirmations");
    outputs[0] = assetDeposit("tx-slow", 5_000_000, 10);
    await runOnce(deps);
    assert.isEmpty(calls.assetNotes, "not before its delay");
    assert.isTrue(logs.some((message) => message.includes("scheduled in 120s")));
    clock += 120_000;
    await runOnce(deps);
    assert.lengthOf(calls.assetNotes, 1);
  });

  it("waits for stock rather than failing, and funds the deposit once stock arrives", async () => {
    const stock = { solanaZat: 1_000_000n };
    const { deps, calls, logs } = fakeFederation({ outputs: [assetDeposit("tx-big", 10_000_000)], stock });
    await runOnce(deps);
    assert.isEmpty(calls.assetNotes);
    assert.isTrue(logs.some((message) => message.includes("STOCK LOW: pool asset 40")));
    stock.solanaZat = 1_000_000_000n;
    await runOnce(deps);
    assert.lengthOf(calls.assetNotes, 1);
  });

  it("never sends a second note for one interrupted mid-send: it waits for a person", async () => {
    let clock = NOW_MS;
    const { deps, calls, logs } = fakeFederation({
      outputs: [assetDeposit("tx-crash", 10_000_000)],
      now: () => clock,
      randomInt: () => 60,
      config: { maxInsertDelaySeconds: 600 },
    });
    await runOnce(deps);
    // The process dies with the send in flight.
    const record = deps.state.openAssetDeposits()[0];
    deps.state.updateAssetDeposit(record.id, { status: "sending" });
    clock += 60_000;
    await runOnce(deps);
    assert.isEmpty(calls.assetNotes, "★ not sent again");
    assert.equal(deps.state.openAssetDeposits()[0].status, "needs_review");
    assert.isTrue(logs.some((message) => message.includes("needs review")));
  });

  /// A deposit whose note is due now, with the note's send replaced by `send`.
  async function dueNote(send: () => Promise<string>) {
    const fake = fakeFederation({ outputs: [assetDeposit("tx-flaky", 10_000_000)] });
    let attempts = 0;
    fake.deps.solana.depositAssetNote = async () => {
      attempts++;
      return send();
    };
    return { ...fake, attempts: () => attempts };
  }

  it("retries a note whose send certainly moved nothing", async () => {
    let fail = true;
    const { deps, attempts } = await dueNote(async () => {
      if (fail) throw new NotSentError("simulation failed: stale root");
      return "asset-note-signature";
    });
    await runOnce(deps);
    assert.equal(deps.state.openAssetDeposits()[0].status, "scheduled", "back in the queue");
    fail = false;
    await runOnce(deps);
    assert.equal(attempts(), 2);
    assert.isEmpty(deps.state.openAssetDeposits(), "done");
  });

  it("★ never retries a note whose send may have landed — a timeout waits for a person, not a second note", async () => {
    const { deps, attempts, logs } = await dueNote(async () => {
      throw new Error("block height exceeded while confirming");
    });
    await runOnce(deps);
    await runOnce(deps);
    assert.equal(attempts(), 1, "sent once");
    assert.equal(deps.state.openAssetDeposits()[0].status, "needs_review");
    assert.isTrue(logs.some((message) => message.includes("outcome unknown")));
  });
});

describe("federation service: cover returns", () => {
  const RELAYER = "RelayerWa11et1111111111111111111111111111111";
  const SLOT_MS = 3_600_000;
  const UNIT = 5_000_000_000n; // 5 SOL
  const SOL_ASSET = 41;
  const solCover = (id: string, owed: bigint): UnsettledJoinSplitOp => ({
    id,
    assetId: SOL_ASSET,
    asset: ASSETS.SOL,
    owed,
    feeZat: OP_FEE,
    createdAt: REQUESTED_AT,
    action: "Cover",
  });
  const solExit = (id: string, owed: bigint): UnsettledJoinSplitOp => ({
    ...solCover(id, owed),
    action: "ExitToZcash",
    zcashAddress: `u1${id}`,
  });
  function returning(options: Partial<FakeOptions> & { clock: { ms: number } }) {
    return fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      stock: { solanaZat: 10_000_000_000n },
      now: () => options.clock.ms,
      randomInt: () => 0,
      ...options,
      config: { coverReturn: { relayer: RELAYER, units: new Map([[SOL_ASSET, UNIT]]), slotSeconds: SLOT_MS / 1000 }, ...options.config },
    });
  }

  it("books a settlement's cover privately, swaps the whole lump, and returns one unit at the next slot — not before", async () => {
    const clock = { ms: NOW_MS };
    const owed = 6_000_000_000n; // a 6 SOL cover
    const exit = 2_000_000_000n;
    const { deps, calls } = returning({ clock, joinSplitOps: [solCover("cover", owed), solExit("real", exit)] });

    await runOnce(deps);
    const [settlement] = deps.state.settlements();
    assert.equal(settlement.coverValue, owed.toString(), "the cover's share, from its intent, in the state file only");
    assert.deepEqual(calls.swaps.map((swap) => swap.amount), [owed + exit], "the lump is still swapped whole");
    assert.isEmpty(calls.returns, "nothing goes back in the run that settled it");
    assert.equal(deps.state.coverReturnSlot(SOL_ASSET), NOW_MS + SLOT_MS, "the first slot is drawn, not opened");

    clock.ms = NOW_MS + SLOT_MS - 1;
    await runOnce(deps);
    assert.isEmpty(calls.returns, "the slot isn't open yet");

    clock.ms = NOW_MS + SLOT_MS;
    await runOnce(deps);
    assert.lengthOf(calls.returns, 1);
    const [sent] = calls.returns;
    assert.deepEqual([sent.asset, sent.amount, sent.relayer], [ASSETS.SOL, UNIT, RELAYER], "one fixed unit, not the settlement's cover");
    // 5 SOL at the oracle is 5 ZEC; the tests' bound is 2% over that.
    assert.equal(sent.maxZatIn, 510_000_000n);
    assert.equal(coverOwed(deps.state, SOL_ASSET), owed - UNIT, "the remainder waits for a later slot");
    assert.equal(deps.state.coverReturnSlot(SOL_ASSET), clock.ms + SLOT_MS, "and the next slot is drawn from now");
    assert.equal(deps.state.coverReturns()[0].status, "done");
  });

  it("sends at most one unit a slot, however much is owed", async () => {
    const clock = { ms: NOW_MS };
    const { deps, calls } = returning({ clock, joinSplitOps: [solCover("a", UNIT * 3n)] });
    await runOnce(deps);
    for (let slot = 1; slot <= 4; slot++) {
      clock.ms = NOW_MS + slot * SLOT_MS;
      await runOnce(deps);
      await runOnce(deps);
    }
    assert.lengthOf(calls.returns, 3, "three units owed, three slots used, the fourth skipped");
    assert.equal(coverOwed(deps.state, SOL_ASSET), 0n);
  });

  it("skips a slot that opens with less than a unit owed, rather than returning the moment one is", async () => {
    const clock = { ms: NOW_MS };
    const ops = [solCover("small", UNIT / 2n)];
    const { deps, calls } = returning({ clock, joinSplitOps: ops });
    await runOnce(deps);

    clock.ms = NOW_MS + SLOT_MS;
    await runOnce(deps);
    assert.isEmpty(calls.returns);
    assert.equal(deps.state.coverReturnSlot(SOL_ASSET), clock.ms + SLOT_MS, "the slot is spent and the next drawn");

    // The ledger crosses a unit mid-slot: nothing moves until the next one.
    ops.push(solCover("more", UNIT / 2n));
    clock.ms += SLOT_MS / 2;
    await runOnce(deps);
    assert.equal(coverOwed(deps.state, SOL_ASSET), UNIT);
    assert.isEmpty(calls.returns, "not when the ledger crossed a unit");

    clock.ms = NOW_MS + 2 * SLOT_MS;
    await runOnce(deps);
    assert.lengthOf(calls.returns, 1);
  });

  it("pays only from stock nobody is owed — a return waits for users, in the same slot", async () => {
    const clock = { ms: NOW_MS };
    const { deps, calls, stock, logs } = returning({ clock, joinSplitOps: [solCover("cover", UNIT)] });
    await runOnce(deps);

    stock.solanaZat = 0n;
    clock.ms = NOW_MS + SLOT_MS;
    await runOnce(deps);
    assert.isEmpty(calls.returns);
    assert.isTrue(logs.some((message) => message.includes("waits for free Solana stock")));
    assert.equal(deps.state.coverReturnSlot(SOL_ASSET), NOW_MS + SLOT_MS, "the slot stays open");

    stock.solanaZat = 1_000_000_000n;
    await runOnce(deps);
    assert.lengthOf(calls.returns, 1);
  });

  it("drops a return that wasn't sent and tries again next run; never resends one whose outcome is unknown", async () => {
    const clock = { ms: NOW_MS };
    const { deps, calls, logs } = returning({ clock, joinSplitOps: [solCover("cover", UNIT * 2n)] });
    let outcome = "not_sent";
    deps.solana.returnCover = async (asset, amount, relayer, maxZatIn) => {
      calls.returns.push({ asset, amount, relayer, maxZatIn });
      if (outcome === "not_sent") throw new SwapNotSentError("worst-case cost is above the bound");
      throw new Error("block height exceeded while confirming");
    };
    await runOnce(deps);

    clock.ms = NOW_MS + SLOT_MS;
    await runOnce(deps);
    assert.lengthOf(calls.returns, 1);
    assert.isEmpty(deps.state.coverReturns(), "nothing moved, so nothing is booked");
    assert.equal(coverOwed(deps.state, SOL_ASSET), UNIT * 2n);

    outcome = "unknown";
    await runOnce(deps);
    assert.lengthOf(calls.returns, 2, "retried in the same slot");
    assert.equal(deps.state.coverReturns()[0].status, "needs_review");
    assert.equal(coverOwed(deps.state, SOL_ASSET), UNIT, "counted as paid: the relayer may be short, never paid twice");
    assert.isTrue(logs.some((message) => message.includes("needs review")));

    await runOnce(deps);
    assert.lengthOf(calls.returns, 2, "the next unit waits for the next slot");
  });

  it("sends a return interrupted by a restart to review", async () => {
    const state = new FederationState();
    state.startCoverReturn({ assetId: SOL_ASSET, asset: ASSETS.SOL, amount: UNIT.toString(), startedAtMs: NOW_MS });
    const { deps } = returning({ clock: { ms: NOW_MS }, state });
    await runOnce(deps);
    assert.equal(state.coverReturns()[0].status, "needs_review");
  });

  it("returns nothing without a policy", async () => {
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      stock: { solanaZat: 10_000_000_000n },
      joinSplitOps: [solCover("cover", UNIT * 2n)],
    });
    await runOnce(deps);
    deps.now = () => NOW_MS + 10 * SLOT_MS;
    await runOnce(deps);
    assert.isEmpty(calls.returns);
    assert.equal(coverOwed(deps.state, SOL_ASSET), UNIT * 2n, "still on the books for when it's turned on");
  });

  it("parses COVER_RETURN_UNITS strictly", () => {
    assert.deepEqual([...parseCoverReturnUnits("X", '{"41":"5000000000"}')], [[41, 5_000_000_000n]]);
    assert.equal(parseCoverReturnUnits("X", undefined).size, 0);
    assert.throws(() => parseCoverReturnUnits("X", '{"41":5}'), /positive whole number/);
    assert.throws(() => parseCoverReturnUnits("X", '{"41":"0"}'), /positive whole number/);
    assert.throws(() => parseCoverReturnUnits("X", '{"sol":"1"}'), /not an asset id/);
    assert.throws(() => parseCoverReturnUnits("X", "[1]"), /JSON object/);
  });
});

describe("federation service: refunds for exits that can't be paid", () => {
  const REFUND_TO = { notePubkey: Buffer.alloc(32, 0x0a), viewPubkey: Buffer.alloc(32, 0x0b) };
  const exit = (id: string, overrides: Partial<UnsettledJoinSplitOp> = {}): UnsettledJoinSplitOp => ({
    id,
    assetId: 40,
    asset: ASSETS.ZEC,
    owed: 50_000_000n,
    feeZat: OP_FEE,
    createdAt: REQUESTED_AT,
    action: "ExitToZcash",
    zcashAddress: `u1${id}`,
    refundTo: REFUND_TO,
    ...overrides,
  });
  const cover = (id: string, assetId = 40): UnsettledJoinSplitOp => ({
    id,
    assetId,
    asset: ASSETS.ZEC,
    owed: 10_000_000n,
    feeZat: OP_FEE,
    createdAt: REQUESTED_AT,
    action: "Cover",
  });

  it("gives a rejected address's exit back as a pool note after the delay, never pays it, then closes it — unblocking its asset", async () => {
    let clock = NOW_MS;
    const { deps, calls, logs } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [exit("bad"), cover("same-asset")],
      badAddresses: { "u1bad": "not a unified address" },
      config: { maxInsertDelaySeconds: 300 },
      randomInt: () => 120,
      now: () => clock,
    });

    await runOnce(deps);
    const [refund] = deps.state.exitRefunds();
    assert.equal(refund.status, "scheduled");
    assert.equal(refund.amount, (50_000_000n - OP_FEE).toString(), "what it owed less the relayer's fee; no exit fee");
    assert.include(refund.reason, "not a unified address");
    assert.isEmpty(calls.refundNotes, "not until its random delay passes");
    assert.isEmpty(calls.sendMany, "and never on Zcash");
    assert.isEmpty(calls.settlements, "nothing on the asset closes while the exit is unresolved");
    assert.isFalse(logs.some((message) => message.includes("exit bad can't be processed")), "taken out of the payouts, not left to nag");

    clock = NOW_MS + 120_000;
    await runOnce(deps);
    assert.deepEqual(calls.refundNotes, [
      { assetId: 40, notePubkey: REFUND_TO.notePubkey.toString("hex"), viewPubkey: REFUND_TO.viewPubkey.toString("hex"), amount: 50_000_000n - OP_FEE },
    ]);
    assert.equal(deps.state.exitRefunds()[0].status, "done");
    assert.lengthOf(calls.settlements, 1);
    assert.sameMembers(calls.settlements[0].opIds, ["bad", "same-asset"], "closed like a paid exit, with the cover it was holding");
    assert.equal(calls.settlements[0].operatorZat, 60_000_000n, "the lump reimburses the refund");

    await runOnce(deps);
    assert.lengthOf(calls.refundNotes, 1, "refunded once");
    assert.isEmpty(calls.sendMany);
  });

  it("refunds an exit that names no Zcash address at all", async () => {
    const { deps, calls } = fakeFederation({ outputs: [stockNote(1_000_000_000)], joinSplitOps: [exit("blank", { zcashAddress: undefined })] });
    await runOnce(deps);
    assert.lengthOf(calls.refundNotes, 1);
    assert.include(deps.state.exitRefunds()[0].reason, "names no Zcash address");
  });

  it("leaves an exit without a refund address for a person, and pays nothing", async () => {
    const { deps, calls, logs } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [exit("old", { refundTo: undefined })],
      badAddresses: { "u1old": "not a unified address" },
    });
    await runOnce(deps);
    assert.isEmpty(calls.refundNotes);
    assert.isEmpty(calls.sendMany);
    assert.isEmpty(deps.state.exitRefunds());
    assert.isTrue(logs.some((message) => message.includes("names no refund address — needs manual review")));
  });

  it("never refunds an exit that can be paid", async () => {
    const { deps, calls } = fakeFederation({ outputs: [stockNote(1_000_000_000)], joinSplitOps: [exit("fine")] });
    await runOnce(deps);
    await runOnce(deps);
    assert.lengthOf(calls.sendMany, 1);
    assert.isEmpty(calls.refundNotes);
    assert.isEmpty(deps.state.exitRefunds());
  });

  it("buys a SOL exit's refund with ZEC at the oracle bound, then makes the note; the lump is still swapped whole", async () => {
    const owed = 2_000_000_000n;
    const { deps, calls } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [exit("sol", { assetId: 41, asset: ASSETS.SOL, owed })],
      badAddresses: { "u1sol": "not a unified address" },
    });
    await runOnce(deps);
    const amount = owed - OP_FEE;
    // SOL and ZEC at the same price: a lamport is a tenth of a zat; 2% bound.
    assert.deepEqual(calls.assetBuys, [{ asset: ASSETS.SOL, amount, maxZatIn: (amount * 102n) / 1000n }]);
    assert.deepEqual(calls.refundNotes.map((note) => [note.assetId, note.amount]), [[41, amount]]);
    assert.deepEqual(calls.swaps.map((swap) => [swap.asset, swap.amount]), [[ASSETS.SOL, owed]], "the lump, whole");
  });

  it("waits for free Solana stock rather than spend what users are owed", async () => {
    const { deps, calls, logs, stock } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      stock: { solanaZat: 0n },
      joinSplitOps: [exit("bad")],
      badAddresses: { "u1bad": "not a unified address" },
    });
    await runOnce(deps);
    assert.isEmpty(calls.refundNotes);
    assert.isTrue(logs.some((message) => message.includes("waits for free Solana stock")));
    stock.solanaZat = 1_000_000_000n;
    await runOnce(deps);
    assert.lengthOf(calls.refundNotes, 1);
  });

  it("retries a note that certainly wasn't sent; never resends one whose outcome is unknown", async () => {
    const { deps, calls, logs } = fakeFederation({
      outputs: [stockNote(1_000_000_000)],
      joinSplitOps: [exit("bad")],
      badAddresses: { "u1bad": "not a unified address" },
    });
    let outcome: "not_sent" | "unknown" = "not_sent";
    deps.solana.depositBoughtNote = async (assetId, address, amount) => {
      calls.refundNotes.push({ assetId, notePubkey: address.notePubkey.toString("hex"), viewPubkey: address.viewPubkey.toString("hex"), amount });
      if (outcome === "not_sent") throw new NotSentError("simulation failed: stale root");
      throw new Error("block height exceeded while confirming");
    };

    await runOnce(deps);
    assert.equal(deps.state.exitRefunds()[0].status, "scheduled", "back a step");
    outcome = "unknown";
    await runOnce(deps);
    assert.lengthOf(calls.refundNotes, 2);
    assert.equal(deps.state.exitRefunds()[0].status, "needs_review");
    assert.isTrue(logs.some((message) => message.includes("needs review")));
    await runOnce(deps);
    assert.lengthOf(calls.refundNotes, 2, "never sent again");
    assert.isEmpty(calls.settlements, "and the exit stays open until a person resolves it");
    assert.isEmpty(calls.sendMany);
  });

  it("sends a refund interrupted by a restart to review", async () => {
    const state = new FederationState();
    const record = state.startExitRefund({
      opId: "bad",
      assetId: 40,
      asset: ASSETS.ZEC,
      amount: "49000000",
      notePubkey: "0a".repeat(32),
      viewPubkey: "0b".repeat(32),
      reason: "Zcash payout address rejected",
      insertAfterMs: NOW_MS,
    });
    state.updateExitRefund(record.id, { status: "sending" });
    const { deps, calls } = fakeFederation({ outputs: [stockNote(1_000_000_000)], state, joinSplitOps: [exit("bad")] });
    await runOnce(deps);
    assert.equal(state.exitRefunds()[0].status, "needs_review");
    assert.isEmpty(calls.refundNotes);
    assert.isEmpty(calls.sendMany, "a refunded exit is never paid as well");
  });
});

describe("federation service: deposits a reorg dropped", () => {
  /// A deposit seen unconfirmed, whose note then vanished.
  async function droppedDeposit(expiry: NonNullable<FakeOptions["expiry"]>) {
    const outputs = [shieldedDeposit("tx-gone", 100_000_000, 2)];
    const fake = fakeFederation({ outputs, confirmations: { "tx-gone": 0 }, expiry });
    await runOnce(fake.deps);
    outputs.length = 0;
    await runOnce(fake.deps);
    return fake;
  }

  it("★ releases a deposit whose transaction expired unmined beyond any reorg — nothing arrived, so nothing is owed or refunded", async () => {
    const { deps, calls, logs } = await droppedDeposit({
      chainHeight: 1_000 + REORG_LIMIT_BLOCKS,
      transactions: { "tx-gone": { status: "expired", expiryHeight: 1_000 } },
    });
    assert.isEmpty(deps.state.observedDeposits(), "no longer owed");
    assert.deepInclude(deps.state.releasedDeposits()[0], { txid: "tx-gone", outputIndex: 0, valueZat: String(100_000_000) });
    assert.isEmpty(calls.assetNotes, "never funded");
    assert.isEmpty(calls.sendMany, "never refunded: the money never arrived");
    assert.isTrue(logs.some((m) => m.includes("released")));
  });

  it("keeps it owed while a reorg could still make it minable", async () => {
    const { deps, logs } = await droppedDeposit({
      chainHeight: 1_000 + REORG_LIMIT_BLOCKS - 1,
      transactions: { "tx-gone": { status: "expired", expiryHeight: 1_000 } },
    });
    assert.lengthOf(deps.state.observedDeposits(), 1);
    assert.isEmpty(deps.state.releasedDeposits());
    assert.isTrue(logs.some((m) => m.includes(`released at height ${1_000 + REORG_LIMIT_BLOCKS}`)));
  });

  it("keeps it owed while it can still be mined, and funds it if it comes back", async () => {
    const outputs = [shieldedDeposit("tx-back", 100_000_000, 2)];
    const expiry = { chainHeight: 900, transactions: { "tx-back": { status: "waiting", expiryHeight: 1_000 } as { status: string; expiryHeight: number } } };
    const { deps, calls } = fakeFederation({ outputs, confirmations: { "tx-back": 0 }, expiry });
    await runOnce(deps);
    outputs.length = 0;
    await runOnce(deps);
    assert.lengthOf(deps.state.observedDeposits(), 1, "in the mempool, not gone");

    // Mined again in a later block, with its note back in the wallet.
    outputs.push(shieldedDeposit("tx-back", 100_000_000, 12));
    expiry.transactions["tx-back"] = { status: "mined", expiryHeight: 1_000 };
    await runOnce(deps);
    assert.deepEqual(calls.assetNotes, [{ assetId: ZEC_ASSET, notePubkey: NOTE_PUBKEY.toString("hex"), amount: 99_500_000n, source: "tx-back:0" }]);
    assert.isEmpty(deps.state.releasedDeposits());
  });

  it("leaves one that never expires, or that the wallet has forgotten, for a person", async () => {
    const never = await droppedDeposit({ chainHeight: 50_000, transactions: { "tx-gone": { status: "waiting", expiryHeight: 0 } } });
    assert.lengthOf(never.deps.state.observedDeposits(), 1);
    const forgotten = await droppedDeposit({ chainHeight: 50_000, transactions: { "tx-gone": null } });
    assert.lengthOf(forgotten.deps.state.observedDeposits(), 1);
    assert.isTrue(forgotten.logs.some((m) => m.includes("no longer knows its transaction — needs manual review")));
  });

  it("still funds a deposit a federation send spent: its transaction is mined, not dropped", async () => {
    const outputs = [shieldedDeposit("tx-spent", 100_000_000, 2)];
    const { deps, calls } = fakeFederation({
      outputs,
      confirmations: { "tx-spent": 12 },
      // The memo is read again from the transaction once the note is spent.
      transactionMemos: { "tx-spent:0": textMemoHex(depositMemo()) },
      expiry: { chainHeight: 50_000, transactions: { "tx-spent": { status: "mined", expiryHeight: 1_000 } } },
    });
    await runOnce(deps);
    outputs.length = 0;
    await runOnce(deps);
    assert.deepEqual(calls.assetNotes, [{ assetId: ZEC_ASSET, notePubkey: NOTE_PUBKEY.toString("hex"), amount: 99_500_000n, source: "tx-spent:0" }]);
    assert.isEmpty(deps.state.releasedDeposits());
  });
});

describe("federation service: without Zcash (ZCASH_BRIDGE=off)", () => {
  const REFUND_TO = { notePubkey: Buffer.alloc(32, 0x0a), viewPubkey: Buffer.alloc(32, 0x0b) };
  const exit = (id: string, overrides: Partial<UnsettledJoinSplitOp> = {}): UnsettledJoinSplitOp => ({
    id,
    assetId: ZEC_ASSET,
    asset: ASSETS.ZEC,
    owed: 50_000_000n,
    feeZat: OP_FEE,
    createdAt: REQUESTED_AT,
    action: "ExitToZcash",
    zcashAddress: `u1${id}`,
    refundTo: REFUND_TO,
    ...overrides,
  });
  /// Every Zcash call throws: with the bridge off, none may happen.
  const offline = (deps: FederationDeps) => {
    deps.zcash = withoutZcash();
  };

  it("touches no Zcash wallet, and publishes a status saying the bridge is off", async () => {
    const { deps, logs } = fakeFederation({
      outputs: [shieldedDeposit("ignored", 50_000_000)],
      config: { zcashBridge: false },
    });
    offline(deps);
    const published: any[] = [];
    deps.publishStatus = (status) => published.push(status);
    await runOnce(deps);
    assert.isFalse(logs.some((message) => message.includes("bridge off")), logs.join("\n"));
    assert.lengthOf(published, 1);
    assert.deepInclude(published[0], { zcashBridge: false, zcashDepositAddress: "", entry: { feeBps: 0 }, exit: { feeBps: 0 } });
    assert.isEmpty(deps.state.openAssetDeposits(), "a Zcash deposit isn't even read");
  });

  it("refunds every exit to Zcash as a pool note", async () => {
    const { deps, calls } = fakeFederation({ joinSplitOps: [exit("home"), exit("broken", { problem: "unreadable intent" })], config: { zcashBridge: false } });
    offline(deps);
    await runOnce(deps);
    assert.lengthOf(deps.state.exitRefunds(), 1, "the broken one goes to a person, as with the bridge on");
    assert.equal(deps.state.exitRefunds()[0].reason, "the Zcash bridge is off");
    assert.deepEqual(calls.refundNotes, [
      { assetId: ZEC_ASSET, notePubkey: REFUND_TO.notePubkey.toString("hex"), viewPubkey: REFUND_TO.viewPubkey.toString("hex"), amount: 50_000_000n - OP_FEE },
    ]);
    assert.isEmpty(calls.sendMany);
  });

  it("still settles a withdrawal", async () => {
    const withdrawal: UnsettledJoinSplitOp = {
      id: "out",
      assetId: ZEC_ASSET,
      asset: ASSETS.ZEC,
      owed: 30_000_000n,
      feeZat: OP_FEE,
      createdAt: REQUESTED_AT,
      action: "WithdrawToSolana",
      recipient: "Recipient9Wa11et111111111111111111111111111",
    };
    const { deps, calls } = fakeFederation({ joinSplitOps: [withdrawal], config: { zcashBridge: false } });
    offline(deps);
    await runOnce(deps);
    assert.lengthOf(calls.settlements, 1);
    assert.deepEqual(calls.settlements[0].opIds, ["out"]);
  });
});
