import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair } from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import * as path from "path";
import { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { MARKETS, MINTS } from "./markets/addresses";
import { AssetLeafSource } from "./join_split";

export const PLAYGROUND_DIR = path.join(__dirname, "..", ".playground");
export const SOLANA_RPC_URL = process.env.PLAYGROUND_SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
export const INDEXER_PORT = 18801;
export const RELAYER_PORT = 18802;
export const OHTTP_GATEWAY_PORT = 18803;
export const OHTTP_RELAY_PORT = 18804;
/// The playground's stand-in for NEAR Intents' 1Click (scripts/fake_one_click.ts).
export const ONE_CLICK_PORT = 18805;
export const DEMO_FAUCET_PORT = 18806;

/// The pool's assets: one tree and one vault each, notes of any amount.
export const ASSETS = {
  zec: { assetId: 40, label: "ZEC", minFee: 10_000n, mint: MINTS.zec },
  sol: { assetId: 41, label: "SOL", minFee: 50_000n, mint: MINTS.wsol },
  usdc: { assetId: 42, label: "USDC", minFee: 10_000n, mint: MINTS.usdc },
};
/// Every liquidity vault the playground can open, in the order /pools lists them.
export const ALL_PLAYGROUND_VAULTS = [
  { vaultId: 1, whirlpool: MARKETS.orca.zecUsdc, pair: "ZEC/USDC", asset: ASSETS.zec },
  { vaultId: 2, whirlpool: MARKETS.orca.zecSol, pair: "ZEC/SOL", asset: ASSETS.zec },
  { vaultId: 3, whirlpool: MARKETS.orca.solUsdc, pair: "SOL/USDC", asset: ASSETS.sol },
  { vaultId: 4, whirlpool: MARKETS.orca.zecSol, pair: "SOL/ZEC", asset: ASSETS.sol },
];
/// The vaults the playground creates: the launch set, ZEC/USDC, ZEC/SOL and SOL/USDC.
export const PLAYGROUND_VAULTS =
  process.env.PLAYGROUND_ALL_VAULTS === "1" ? ALL_PLAYGROUND_VAULTS : ALL_PLAYGROUND_VAULTS.filter((vault) => vault.vaultId !== 4);
/// run.ts's default: a deposit is funded once it has this many confirmations.
export const MIN_CONFIRMATIONS = 10;

/// Which Zcash chain the federation side runs against (`playground.sh up --testnet`).
export type ZcashNetwork = "regtest" | "testnet" | "off";

export const ZCASH_NETWORK: ZcashNetwork = (() => {
  const value = process.env.PLAYGROUND_ZCASH ?? "regtest";
  if (value !== "regtest" && value !== "testnet" && value !== "off") {
    throw new Error(`PLAYGROUND_ZCASH must be regtest, testnet or off, got "${value}"`);
  }
  return value;
})();

export const ZCASH_BRIDGE_ON = (() => {
  const value = process.env.PLAYGROUND_BRIDGE ?? "on";
  if (value !== "on" && value !== "off") throw new Error(`PLAYGROUND_BRIDGE must be on or off, got "${value}"`);
  if (value === "off" && ZCASH_NETWORK === "regtest") throw new Error("PLAYGROUND_BRIDGE=off is for testnet (the demo) or PLAYGROUND_ZCASH=off");
  return value === "on" && ZCASH_NETWORK !== "off";
})();

/// The testnet Zallet's account that the stand-in's coins live in.
export const TESTNET_ONE_CLICK_ACCOUNT = "oneclick";
/// The stand-in's deposits and signing key (scripts/fake_one_click.ts).
export const STAND_IN_STATE = path.join(__dirname, "..", ".stand-in", "state.json");
export const TESTNET_USER_ZALLET = {
  url: process.env.ZCASH_TESTNET_USER_ZALLET_URL ?? "http://127.0.0.1:40242",
  account: "user",
};

export const TESTNET_MIN_CONFIRMATIONS = (() => {
  const value = Number(process.env.PLAYGROUND_MIN_CONFIRMATIONS ?? 3);
  if (!Number.isInteger(value) || value < 1) throw new Error("PLAYGROUND_MIN_CONFIRMATIONS must be a whole number of blocks, at least 1");
  return value;
})();

/// Where NU7 activated on public Testnet (Zebra 7.0.0-rc.0, librustzcash).
export const TESTNET_NU7_ACTIVATION_HEIGHT = 4_465_026;

export const TESTNET_ZALLET = {
  url: process.env.ZCASH_TESTNET_ZALLET_URL ?? "http://127.0.0.1:40232",
  user: "zebra",
  password: process.env.ZCASH_TESTNET_RPC_PASSWORD ?? "zebra",
};
export const TESTNET_FEDERATION_ACCOUNT = "federation";

/// What the federation side publishes to the user side once it is ready.
export interface Stack {
  programId: string;
  operator: string;
  relayer: string;
  trader: string;
  complianceRawPubHex: string;
  zcashNetwork: ZcashNetwork;
  /// Off for PLAYGROUND_ZCASH=off and for the testnet demo (PLAYGROUND_BRIDGE=off).
  zcashBridge: boolean;
  minConfirmations: number;
  federationAccount: string;
  federationAddress: string;
  /// The playground's own Zcash user wallet: regtest only.
  userAccount: string | null;
  userAddress: string | null;
  relayerUrl: string;
  indexerUrl: string;
  ohttpRelayUrl?: string;
  ohttpKeysHex?: string;
  oneClickUrl?: string;
  oneClickManagerPubkey?: string;
}

export const playgroundPath = (name: string) => path.join(PLAYGROUND_DIR, name);

export function readJson<T>(name: string): T | null {
  const file = playgroundPath(name);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
}

export function writeJson(name: string, value: unknown): void {
  mkdirSync(PLAYGROUND_DIR, { recursive: true });
  writeFileSync(playgroundPath(name), JSON.stringify(value, null, 2));
}

export function loadKeypair(name: string): Keypair | null {
  const secret = readJson<number[]>(`keys/${name}.json`);
  return secret ? Keypair.fromSecretKey(Uint8Array.from(secret)) : null;
}

export function saveKeypair(name: string, keypair: Keypair): void {
  mkdirSync(playgroundPath("keys"), { recursive: true });
  writeJson(`keys/${name}.json`, [...keypair.secretKey]);
}

export function loadIdl(): any {
  return JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "sol_zcash_bridge.json"), "utf8"));
}

/// The pool program, for building instructions a stealth wallet signs itself.
export function readOnlyProgram(connection: Connection): anchor.Program<SolZcashBridge> {
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(Keypair.generate()), { commitment: "confirmed" });
  return new anchor.Program<SolZcashBridge>(loadIdl(), provider);
}

/// The leaf indexer over HTTP, as the app reaches it: whole assets only.
export function httpAssetLeafSource(indexerUrl: string): AssetLeafSource {
  return {
    async assetLeaves(assetId: number, fromIndex = 0) {
      const response = await fetch(`${indexerUrl}/v1/asset-leaves?asset=${assetId}&fromIndex=${fromIndex}`);
      // The indexer only knows assets something has been shielded into.
      if (response.status === 404) return { leaves: [], total: 0 };
      const body: any = await response.json();
      if (!response.ok) throw new Error(`indexer: ${body.error ?? response.status}`);
      return body;
    },
  };
}
