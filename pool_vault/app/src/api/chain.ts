// What the app reads straight from Solana, rather than being told.

import { BorshAccountsCoder, utils } from "@coral-xyz/anchor";
import idl from "@repo/target/idl/sol_zcash_bridge.json";
import { Connection, PublicKey } from "@solana/web3.js";
import type { PoolAsset } from "../pool/asset_deposit";

export const MINTS = {
  zec: new PublicKey("A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS"),
  usdc: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
};

export async function readPoolAssets(connection: Connection, programId: PublicKey): Promise<PoolAsset[]> {
  const discriminator = Buffer.from(idl.accounts.find((account) => account.name === "SplPoolAsset")!.discriminator);
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(discriminator) } }],
  });
  const coder = new BorshAccountsCoder(idl as never);
  return accounts
    .map(({ account }) => {
      const asset = coder.decode("SplPoolAsset", account.data) as Record<string, any>;
      // Both spellings, as for the federation config below.
      const field = (camel: string, snake: string) => asset[camel] ?? asset[snake];
      return {
        assetId: field("assetId", "asset_id") as number,
        mint: field("mint", "mint") as PublicKey,
        depositFeeBps: field("depositFeeBps", "deposit_fee_bps") as number,
        withdrawFeeBps: field("withdrawFeeBps", "withdraw_fee_bps") as number,
        feeTreasury: field("feeTreasury", "fee_treasury") as PublicKey,
      };
    })
    .sort((a, b) => a.assetId - b.assetId);
}

export interface FederationConfig {
  authority: PublicKey;
  operator: PublicKey;
  paused: boolean;
  /// X25519 public key, raw 32 bytes: what an exit destination is encrypted to.
  complianceViewingPubkey: Uint8Array;
}

/// `SolFederationConfig`, the program's own account.
export async function readFederationConfig(connection: Connection, programId: PublicKey): Promise<FederationConfig> {
  const address = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], programId)[0];
  const account = await connection.getAccountInfo(address);
  if (!account) throw new Error(`the pool isn't set up on this network: no federation config at ${address.toBase58()}`);

  const coder = new BorshAccountsCoder(idl as never);
  // "SolFederationConfig" is the IDL's own name for the account.
  const config = coder.decode("SolFederationConfig", account.data) as Record<string, unknown>;

  const field = <T,>(camel: string, snake: string): T => {
    const value = config[camel] ?? config[snake];
    if (value === undefined) throw new Error(`the federation config has no ${camel}: the program's layout has changed`);
    return value as T;
  };

  return {
    authority: field<PublicKey>("authority", "authority"),
    operator: field<PublicKey>("operator", "operator"),
    paused: field<boolean>("paused", "paused"),
    complianceViewingPubkey: Uint8Array.from(field<number[]>("complianceViewingPubkey", "compliance_viewing_pubkey")),
  };
}

/// A liquidity vault as the page shows it.
export interface LiquidityVaultView {
  address: PublicKey;
  vaultId: number;
  assetId: number;
  venue: number;
  market: PublicKey;
  tickLower: number;
  tickUpper: number;
  totalShares: bigint;
  /// What the shares are worth, in the asset's base units, at the last mark.
  deployed: bigint;
  sealed: boolean;
  window: number;
  valuedAt: number;
  hasPosition: boolean;
  /// The venue's position account the vault owns, when it has one.
  position: PublicKey | null;
  /// Value in the pool, not yet in the market — arrived since the last deploy.
  undeployed: bigint;
  /// Value the vault still owes back to the pool for redemptions.
  owedToPool: bigint;
  /// Kept back from each redemption, in bps; stays with the holders.
  withdrawFeeBps: number;
  /// The business's cut of the trading fees the position earns, in bps.
  performanceFeeBps: number;
}

/// Every liquidity vault, decoded with the program's IDL like the federation config above.
export async function readLiquidityVaults(connection: Connection, programId: PublicKey): Promise<LiquidityVaultView[]> {
  const coder = new BorshAccountsCoder(idl as never);
  const discriminator = coder.accountDiscriminator("LiquidityVault");
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(discriminator) } }],
  });
  return accounts
    .map(({ pubkey, account }) => {
      const v = coder.decode("LiquidityVault", account.data) as Record<string, any>;
      // camelCase under Node, snake_case in the browser bundle — see above.
      const get = (camel: string, snake: string) => v[camel] ?? v[snake];
      const position = get("position", "position") as PublicKey;
      return {
        address: pubkey,
        vaultId: get("vaultId", "vault_id") as number,
        assetId: get("assetId", "asset_id") as number,
        venue: get("venue", "venue") as number,
        market: get("market", "market") as PublicKey,
        tickLower: get("tickLower", "tick_lower") as number,
        tickUpper: get("tickUpper", "tick_upper") as number,
        totalShares: BigInt(get("totalShares", "total_shares").toString()),
        deployed: BigInt(get("deployed", "deployed").toString()),
        sealed: get("sealed", "sealed") as boolean,
        window: get("window", "window") as number,
        valuedAt: Number(get("valuedAt", "valued_at").toString()),
        hasPosition: !position.equals(PublicKey.default),
        position: position.equals(PublicKey.default) ? null : position,
        undeployed: BigInt(get("undeployed", "undeployed").toString()),
        owedToPool: BigInt(get("owedToPool", "owed_to_pool").toString()),
        withdrawFeeBps: Number(get("withdrawFeeBps", "withdraw_fee_bps") ?? 0),
        performanceFeeBps: Number(get("performanceFeeBps", "performance_fee_bps") ?? 0),
      };
    })
    .sort((a, b) => a.vaultId - b.vaultId);
}

export const VAULT_RATE_SCALE = 1_000_000_000_000n;
export function vaultRate(
  vault: Pick<LiquidityVaultView, "totalShares" | "deployed"> & { withdrawFeeBps?: number },
  direction: "allocate" | "redeem"
): bigint {
  const { totalShares: shares, deployed } = vault;
  if (direction === "allocate") return shares === 0n || deployed === 0n ? VAULT_RATE_SCALE : (shares * VAULT_RATE_SCALE) / deployed;
  if (shares === 0n) throw new Error("this vault has no shares to redeem");
  // Less the withdrawal fee, capped at 1% — LiquidityVault::redeem_rate.
  const kept = 10_000n - BigInt(Math.min(vault.withdrawFeeBps ?? 0, 100));
  return (deployed * kept * VAULT_RATE_SCALE) / (shares * 10_000n);
}

