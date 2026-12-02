import { createHash } from "crypto";
import { Connection, PublicKey } from "@solana/web3.js";
import { Asset } from "./planner";

export const PYTH_RECEIVER_PROGRAM_ID = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
export const PYTH_PUSH_ORACLE_PROGRAM_ID = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// Pyth feed ids (hermes.pyth.network/v2/price_feeds), checked 2026-09-14.
export const PYTH_FEED_IDS: Record<Asset, string> = {
  ZEC: "be9b59d178f0d6a97ab4c343bff2aa69caa1eaae3e9048a65788c529b125bb24",
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  USDC: "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
};

export const ASSET_DECIMALS: Record<Asset, number> = { ZEC: 8, SOL: 9, USDC: 6 };

const PRICE_UPDATE_V2_DISCRIMINATOR = createHash("sha256").update("account:PriceUpdateV2").digest().subarray(0, 8);

export interface UsdPrice {
  price: number;
  confidence: number;
  /// Unix seconds.
  publishTime: number;
}

export interface PriceFeed {
  /// Throws `PriceUnavailableError` when no trustworthy price can be had.
  usdPrice(asset: Asset): Promise<UsdPrice>;
}

/// No price the federation should trade on: missing, stale, unverified or too uncertain.
export class PriceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceUnavailableError";
  }
}

export function pythPushFeedAccount(feedIdHex: string, shard = 0, pushOracleProgram = PYTH_PUSH_ORACLE_PROGRAM_ID): PublicKey {
  const shardBytes = Buffer.alloc(2);
  shardBytes.writeUInt16LE(shard);
  return PublicKey.findProgramAddressSync([shardBytes, Buffer.from(feedIdHex, "hex")], pushOracleProgram)[0];
}

export interface PythPriceUpdate {
  verification: "Full" | "Partial";
  feedId: string;
  price: bigint;
  confidence: bigint;
  exponent: number;
  publishTime: number;
}

export function decodePythPriceUpdate(data: Buffer): PythPriceUpdate {
  if (data.length < 8 || !data.subarray(0, 8).equals(PRICE_UPDATE_V2_DISCRIMINATOR)) {
    throw new PriceUnavailableError("not a Pyth PriceUpdateV2 account");
  }
  let offset = 8 + 32;
  const tag = data[offset];
  if (tag !== 0 && tag !== 1) throw new PriceUnavailableError(`unknown verification level ${tag}`);
  offset += tag === 0 ? 2 : 1;
  if (data.length < offset + 32 + 8 + 8 + 4 + 8) throw new PriceUnavailableError("price update account too short");
  const feedId = data.subarray(offset, offset + 32).toString("hex");
  offset += 32;
  const price = data.readBigInt64LE(offset);
  offset += 8;
  const confidence = data.readBigUInt64LE(offset);
  offset += 8;
  const exponent = data.readInt32LE(offset);
  offset += 4;
  const publishTime = Number(data.readBigInt64LE(offset));
  return { verification: tag === 0 ? "Partial" : "Full", feedId, price, confidence, exponent, publishTime };
}

export function usdPriceFrom(
  update: PythPriceUpdate,
  options: { feedIdHex: string; nowSeconds: number; maxAgeSeconds: number; maxConfidenceBps: number }
): UsdPrice {
  if (update.feedId !== options.feedIdHex) throw new PriceUnavailableError("price account is for another feed");
  if (update.verification !== "Full") throw new PriceUnavailableError("price update is only partially verified");
  const age = options.nowSeconds - update.publishTime;
  if (age > options.maxAgeSeconds) throw new PriceUnavailableError(`price is ${age}s old (limit ${options.maxAgeSeconds}s)`);
  const scale = 10 ** update.exponent;
  const price = Number(update.price) * scale;
  const confidence = Number(update.confidence) * scale;
  if (!(price > 0)) throw new PriceUnavailableError("price is not positive");
  if (confidence > (price * options.maxConfidenceBps) / 10_000) {
    throw new PriceUnavailableError(`price is too uncertain (±${confidence} on ${price})`);
  }
  return { price, confidence, publishTime: update.publishTime };
}

export class PythPushPriceFeed implements PriceFeed {
  constructor(
    private readonly connection: Connection,
    private readonly options: {
      maxAgeSeconds: number;
      maxConfidenceBps: number;
      /// Unix milliseconds. Defaults to Date.now.
      now?: () => number;
      /// Overrides the derived shard-0 accounts.
      accounts?: Partial<Record<Asset, PublicKey>>;
    }
  ) {}

  async usdPrice(asset: Asset): Promise<UsdPrice> {
    const feedIdHex = PYTH_FEED_IDS[asset];
    const account = this.options.accounts?.[asset] ?? pythPushFeedAccount(feedIdHex);
    let info;
    try {
      info = await this.connection.getAccountInfo(account, "confirmed");
    } catch (err) {
      throw new PriceUnavailableError(`reading the ${asset}/USD price failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!info) throw new PriceUnavailableError(`no ${asset}/USD price account at ${account.toBase58()}`);
    if (!info.owner.equals(PYTH_RECEIVER_PROGRAM_ID)) {
      throw new PriceUnavailableError(`the ${asset}/USD price account isn't owned by Pyth's receiver program`);
    }
    return usdPriceFrom(decodePythPriceUpdate(info.data), {
      feedIdHex,
      nowSeconds: Math.floor((this.options.now ?? Date.now)() / 1000),
      maxAgeSeconds: this.options.maxAgeSeconds,
      maxConfidenceBps: this.options.maxConfidenceBps,
    });
  }
}

export function minZecOut(asset: Asset, amount: bigint, prices: { asset: UsdPrice; zec: UsdPrice }, maxDeviationBps: number): bigint {
  const zec = ((Number(amount) / 10 ** ASSET_DECIMALS[asset]) * prices.asset.price) / prices.zec.price;
  return BigInt(Math.floor((zec * 1e8 * (10_000 - maxDeviationBps)) / 10_000));
}

/// What `amount` of `asset` (base units) is worth in zatoshis at the oracle prices, rounded down.
export function oracleZecValue(asset: Asset, amount: bigint, prices: { asset: UsdPrice; zec: UsdPrice }): bigint {
  return minZecOut(asset, amount, prices, 0);
}

export function oracleAssetValue(asset: Asset, zat: bigint, prices: { asset: UsdPrice; zec: UsdPrice }): bigint {
  const units = ((Number(zat) / 1e8) * prices.zec.price) / prices.asset.price;
  return BigInt(Math.floor(units * 10 ** ASSET_DECIMALS[asset]));
}

export function maxZecIn(asset: Asset, amount: bigint, prices: { asset: UsdPrice; zec: UsdPrice }, maxDeviationBps: number): bigint {
  const zec = ((Number(amount) / 10 ** ASSET_DECIMALS[asset]) * prices.asset.price) / prices.zec.price;
  return BigInt(Math.ceil((zec * 1e8 * (10_000 + maxDeviationBps)) / 10_000));
}

export function maxUsdcIn(zat: bigint, prices: { usdc: UsdPrice; zec: UsdPrice }, maxDeviationBps: number): bigint {
  const usdc = ((Number(zat) / 1e8) * prices.zec.price) / prices.usdc.price;
  return BigInt(Math.ceil((usdc * 1e6 * (10_000 + maxDeviationBps)) / 10_000));
}
