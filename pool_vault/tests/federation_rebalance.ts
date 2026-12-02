import { assert } from "chai";
import { createHash } from "crypto";
import { BufferPolicy, planBufferBuy, validateBufferPolicy } from "../federation/buffer";
import {
  PYTH_FEED_IDS,
  PriceUnavailableError,
  decodePythPriceUpdate,
  maxUsdcIn,
  minZecOut,
  pythPushFeedAccount,
  usdPriceFrom,
} from "../federation/prices";

const NOW = 1_800_000_000;
const price = (usd: number) => ({ price: usd, confidence: 0, publishTime: NOW });

/// A PriceUpdateV2 account as Pyth's receiver program lays it out.
function priceUpdateAccount(fields: {
  verification?: "Full" | "Partial";
  feedIdHex?: string;
  price?: bigint;
  confidence?: bigint;
  exponent?: number;
  publishTime?: number;
}): Buffer {
  const discriminator = createHash("sha256").update("account:PriceUpdateV2").digest().subarray(0, 8);
  const verification = fields.verification === "Partial" ? Buffer.from([0, 3]) : Buffer.from([1]);
  const message = Buffer.alloc(32 + 8 + 8 + 4 + 8 + 8 + 8 + 8);
  Buffer.from(fields.feedIdHex ?? PYTH_FEED_IDS.ZEC, "hex").copy(message, 0);
  message.writeBigInt64LE(fields.price ?? 117_567_185_908n, 32);
  message.writeBigUInt64LE(fields.confidence ?? 16_110_752n, 40);
  message.writeInt32LE(fields.exponent ?? -8, 48);
  message.writeBigInt64LE(BigInt(fields.publishTime ?? NOW), 52);
  return Buffer.concat([discriminator, Buffer.alloc(32, 7), verification, message, Buffer.alloc(8)]);
}

describe("rebalancing: Pyth prices", () => {
  it("derives the shard-0 push feed accounts that hold ZEC, SOL and USDC prices on mainnet", () => {
    // Read from mainnet 2026-09-14, owned by Pyth's receiver program.
    assert.equal(pythPushFeedAccount(PYTH_FEED_IDS.ZEC).toBase58(), "HzdKMXqocYWqy7mh8AKDoZFJinjeGMfBKmGAxGbasc28");
    assert.equal(pythPushFeedAccount(PYTH_FEED_IDS.SOL).toBase58(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
    assert.equal(pythPushFeedAccount(PYTH_FEED_IDS.USDC).toBase58(), "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX");
  });

  it("decodes fully and partially verified updates, and refuses another account type", () => {
    const full = decodePythPriceUpdate(priceUpdateAccount({}));
    assert.deepEqual(full, {
      verification: "Full",
      feedId: PYTH_FEED_IDS.ZEC,
      price: 117_567_185_908n,
      confidence: 16_110_752n,
      exponent: -8,
      publishTime: NOW,
    });
    assert.equal(decodePythPriceUpdate(priceUpdateAccount({ verification: "Partial" })).price, 117_567_185_908n, "a partial update is two bytes longer");

    const other = priceUpdateAccount({});
    other[0] ^= 1;
    assert.throws(() => decodePythPriceUpdate(other), PriceUnavailableError, /not a Pyth PriceUpdateV2/);
  });

  it("gives a USD price only from a fresh, fully verified, confident update for the right feed", () => {
    const options = { feedIdHex: PYTH_FEED_IDS.ZEC, nowSeconds: NOW + 30, maxAgeSeconds: 60, maxConfidenceBps: 100 };
    const usd = usdPriceFrom(decodePythPriceUpdate(priceUpdateAccount({})), options);
    assert.closeTo(usd.price, 1175.67185908, 1e-9);
    assert.closeTo(usd.confidence, 0.16110752, 1e-12);

    const refused = (fields: Parameters<typeof priceUpdateAccount>[0], pattern: RegExp, overrides = {}) =>
      assert.throws(() => usdPriceFrom(decodePythPriceUpdate(priceUpdateAccount(fields)), { ...options, ...overrides }), PriceUnavailableError, pattern);
    refused({ publishTime: NOW - 31 }, /old/);
    refused({ verification: "Partial" }, /partially verified/);
    refused({ feedIdHex: PYTH_FEED_IDS.SOL }, /another feed/);
    refused({ confidence: 1_200_000_000n }, /too uncertain/);
    refused({ price: 0n }, /not positive/);
  });

  it("bounds a sale's least ZEC out and a purchase's most USDC in by the oracle price", () => {
    // 1 SOL at $100 is 0.1 ZEC at $1,000; 2% below that is the floor.
    assert.equal(minZecOut("SOL", 1_000_000_000n, { asset: price(100), zec: price(1_000) }, 200), 9_800_000n);
    // 100 USDC at $1 is 0.1 ZEC.
    assert.equal(minZecOut("USDC", 100_000_000n, { asset: price(1), zec: price(1_000) }, 0), 10_000_000n);
    // 1 ZEC at $1,000 costs at most 1,020 USDC.
    assert.equal(maxUsdcIn(100_000_000n, { usdc: price(1), zec: price(1_000) }, 200), 1_020_000_000n);
  });
});

describe("rebalancing: USDC buffer", () => {
  const ZEC = 100_000_000n;
  const policy: BufferPolicy = {
    solanaLowZat: 5n * ZEC,
    solanaTargetZat: 10n * ZEC,
    maxTradeZat: 3n * ZEC,
    minTradeZat: ZEC / 10n,
    minSecondsBetweenTrades: 600,
  };
  const plan = (overrides: Partial<Parameters<typeof planBufferBuy>[0]> = {}) =>
    planBufferBuy({
      solanaBalanceZat: 4n * ZEC,
      usdcAvailable: 10_000_000_000n,
      prices: { zec: price(1_000), usdc: price(1) },
      maxPriceDeviationBps: 200,
      policy,
      nowSeconds: NOW,
      ...overrides,
    });

  it("does nothing while the Solana stock is at or above its low mark", () => {
    assert.deepEqual(plan({ solanaBalanceZat: 5n * ZEC }), { action: "none" });
  });

  it("buys back toward the target, one capped trade at a time, at no more than the oracle bound", () => {
    assert.deepEqual(plan(), { action: "buy", zat: 3n * ZEC, maxUsdcIn: 3_060_000_000n });
    assert.deepEqual(plan({ solanaBalanceZat: 8n * ZEC, policy: { ...policy, solanaLowZat: 9n * ZEC } }), {
      action: "buy",
      zat: 2n * ZEC,
      maxUsdcIn: 2_040_000_000n,
    });
  });

  it("shrinks a buy to what the buffer can pay at the worst allowed price, and waits when that's too small", () => {
    assert.deepEqual(plan({ usdcAvailable: 1_530_000_000n }), { action: "buy", zat: 150_000_000n, maxUsdcIn: 1_530_000_000n });
    assert.equal(plan({ usdcAvailable: 50_000_000n }).action, "wait");
    assert.equal(plan({ usdcAvailable: 0n }).action, "wait");
  });

  it("spaces buys apart", () => {
    const waiting = plan({ lastTradeStartedAtSeconds: NOW - 599 });
    assert.deepEqual(waiting, { action: "wait", reason: "the last buy started 599s ago" });
    assert.equal(plan({ lastTradeStartedAtSeconds: NOW - 600 }).action, "buy");
  });

  it("refuses a policy that could buy nothing, buy past its target, or overlap an unconfirmed buy", () => {
    assert.doesNotThrow(() => validateBufferPolicy(policy));
    assert.throws(() => validateBufferPolicy({ ...policy, solanaTargetZat: 4n * ZEC }), /below solanaLowZat/);
    assert.throws(() => validateBufferPolicy({ ...policy, minTradeZat: 0n }), /trade sizes/);
    assert.throws(() => validateBufferPolicy({ ...policy, minSecondsBetweenTrades: 60 }), /at least 120/);
  });
});
