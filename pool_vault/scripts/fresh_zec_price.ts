// Writes the Pyth ZEC push account with a current publish time and Orca's ZEC price, as a
// solana-test-validator --account file. Mainnet's sponsored ZEC feed can go weeks without an
// update, and a fork copies it once, so the playground's ZEC vaults would never mark.
// Usage: ts-node scripts/fresh_zec_price.ts OUT.json   (prints the account's address)
import { writeFileSync } from "fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { MARKETS, MINTS } from "./markets/addresses";
import { PYTH_FEED_IDS, pythPushFeedAccount } from "../federation/prices";

const DECIMALS: Record<string, number> = { [MINTS.zec.toBase58()]: 8, [MINTS.usdc.toBase58()]: 6, [MINTS.wsol.toBase58()]: 9 };

/// Units of mint B per unit of mint A, from a whirlpool's sqrt price.
async function whirlpoolPrice(connection: Connection, pool: PublicKey): Promise<{ a: string; b: string; price: number }> {
  const info = await connection.getAccountInfo(pool);
  if (!info) throw new Error(`whirlpool ${pool.toBase58()} not found`);
  const data = info.data;
  let sqrt = 0n;
  for (let i = 15; i >= 0; i--) sqrt = (sqrt << 8n) | BigInt(data[65 + i]);
  const a = new PublicKey(data.subarray(101, 133)).toBase58();
  const b = new PublicKey(data.subarray(181, 213)).toBase58();
  const root = Number(sqrt) / 2 ** 64;
  return { a, b, price: root * root * 10 ** (DECIMALS[a] - DECIMALS[b]) };
}

/// A PriceUpdateV2's price and publish time.
function readFeed(data: Buffer): { price: number; exponent: number } {
  if (data[40] !== 1) throw new Error("expected a fully verified price update");
  const at = 41;
  return { price: Number(data.readBigInt64LE(at + 32)), exponent: data.readInt32LE(at + 48) };
}

async function main() {
  const out = process.argv[2];
  if (!out) throw new Error("usage: fresh_zec_price.ts OUT.json");
  const connection = new Connection(process.env.MARKET_FORK_SOURCE_RPC ?? "https://api.mainnet-beta.solana.com", "confirmed");
  const zecAccount = pythPushFeedAccount(PYTH_FEED_IDS.ZEC);
  const solAccount = pythPushFeedAccount(PYTH_FEED_IDS.SOL);
  const usdcAccount = pythPushFeedAccount(PYTH_FEED_IDS.USDC);
  const [zecInfo, solInfo, usdcInfo] = await connection.getMultipleAccountsInfo([zecAccount, solAccount, usdcAccount]);
  if (!zecInfo || !solInfo || !usdcInfo) throw new Error("a Pyth price account is missing");
  const sol = readFeed(solInfo.data);
  const usdc = readFeed(usdcInfo.data);
  const solUsd = sol.price * 10 ** sol.exponent;
  const usdcUsd = usdc.price * 10 ** usdc.exponent;

  // ZEC in USD through both cloned ZEC pools; the vaults mark against each.
  const zecUsdc = await whirlpoolPrice(connection, MARKETS.orca.zecUsdc);
  const zecSol = await whirlpoolPrice(connection, MARKETS.orca.zecSol);
  const zec = MINTS.zec.toBase58();
  const viaUsdc = (zecUsdc.a === zec ? zecUsdc.price : 1 / zecUsdc.price) * usdcUsd;
  const viaSol = (zecSol.a === zec ? zecSol.price : 1 / zecSol.price) * solUsd;
  const zecUsd = Math.sqrt(viaUsdc * viaSol);

  const data = Buffer.from(zecInfo.data);
  const at = 41;
  const exponent = data.readInt32LE(at + 48);
  const price = BigInt(Math.round(zecUsd / 10 ** exponent));
  const confidence = price / 10_000n; // 1 bp
  const now = BigInt(Math.floor(Date.now() / 1000));
  data.writeBigInt64LE(price, at + 32);
  data.writeBigUInt64LE(confidence, at + 40);
  data.writeBigInt64LE(now, at + 52); // publish_time
  data.writeBigInt64LE(now, at + 60); // prev_publish_time
  data.writeBigInt64LE(price, at + 68); // ema_price
  data.writeBigUInt64LE(confidence, at + 76); // ema_conf

  writeFileSync(
    out,
    JSON.stringify({
      pubkey: zecAccount.toBase58(),
      account: {
        lamports: zecInfo.lamports,
        data: [data.toString("base64"), "base64"],
        owner: zecInfo.owner.toBase58(),
        executable: false,
        rentEpoch: 0,
        space: data.length,
      },
    })
  );
  console.error(`ZEC price for the fork: $${zecUsd.toFixed(2)} (Orca ZEC/USDC $${viaUsdc.toFixed(2)}, ZEC/SOL $${viaSol.toFixed(2)})`);
  console.log(zecAccount.toBase58());
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
