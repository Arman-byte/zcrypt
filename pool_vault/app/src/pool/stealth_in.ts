import { Connection, PublicKey } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { JOIN_SPLIT_CIRCUIT } from "../config";
import { PoolAsset, depositSplit, reshieldAssetFromStealth } from "./asset_deposit";
import { poolWorker } from "./prover";
import { Session } from "./session";

export interface StealthHolding {
  /// The note index the wallet's address is derived from.
  index: number;
  destination: string;
  /// What it holds of the asset's token, in base units.
  held: bigint;
  /// Its SOL, which pays for the move.
  lamports: bigint;
}

/// The stealth wallets among `indices` that hold any of the asset's token.
export async function stealthHoldings(
  session: Session,
  connection: Connection,
  asset: PoolAsset,
  indices: number[]
): Promise<StealthHolding[]> {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  if (unique.length === 0) return [];
  const wallets = await session.stealthWallets(unique);
  const read = await Promise.all(
    wallets.map(async (entry) => {
      const owner = new PublicKey(entry.destination);
      let held = 0n;
      try {
        held = (await getAccount(connection, getAssociatedTokenAddressSync(asset.mint, owner, true))).amount;
      } catch {
        // No token account is the normal case: this note's spend paid nobody on Solana.
      }
      const lamports = held > 0n ? BigInt(await connection.getBalance(owner, "confirmed")) : 0n;
      return { index: entry.index, destination: entry.destination, held, lamports };
    })
  );
  return read.filter((entry) => entry.held > 0n);
}

/// Proves a note for everything `wallet` holds and deposits it from that wallet.
export async function moveStealthIn(options: {
  session: Session;
  connection: Connection;
  programId: PublicKey;
  asset: PoolAsset;
  leaves: string[];
  notesHex: string[];
  wallet: StealthHolding;
  onStatus?: (status: string) => void;
}): Promise<string> {
  const { session, connection, programId, asset, leaves, notesHex, wallet, onStatus } = options;
  if (wallet.lamports === 0n) {
    throw new Error(`stealth wallet ${wallet.destination.slice(0, 8)}… has no SOL to pay the fee for moving its tokens`);
  }
  onStatus?.("Proving the new note.");
  const proof = await poolWorker.joinSplitProve({
    assetId: asset.assetId,
    leaves,
    notes: notesHex,
    spend: [],
    owed: "0",
    depositing: depositSplit(asset, wallet.held).value.toString(),
    signer: wallet.destination,
    fee: "0",
    circuit: JOIN_SPLIT_CIRCUIT,
  });
  onStatus?.("Signing as that wallet — a key no extension can hold.");
  return reshieldAssetFromStealth({
    connection,
    programId,
    wallet: new PublicKey(wallet.destination),
    asset,
    amount: wallet.held,
    proof,
    sign: (message) => session.signStealth(wallet.index, message),
  });
}
