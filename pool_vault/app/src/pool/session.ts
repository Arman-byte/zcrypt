// The user's session: the wallet that signed, and the notes it owns.

import { PublicKey } from "@solana/web3.js";
import { assetCache } from "./cache";
import { AssetPageSource, syncAsset } from "./asset_sync";
import { poolWorker } from "./prover";
import type { WalletSigner } from "./wallet";
import type { OwnedAssetNote } from "./work";
import type { StealthPurpose } from "@repo/scripts/stealth";

export class Session {
  private constructor(
    readonly signer: WalletSigner,
    /// The public half of the stealth meta-address, hex. Display only.
    readonly metaAddress: { spendPub: string; viewPub: string }
  ) {}

  /// Asks the wallet for the one signature everything else derives from.
  static async open(signer: WalletSigner): Promise<Session> {
    const signature = await signer.signMessage(await poolWorker.seedMessage());
    return new Session(signer, await poolWorker.open(signature));
  }

  close(): Promise<void> {
    return poolWorker.close();
  }

  /// Every note of this wallet in `assetId`, with its AMOUNT and whether it has been spent.
  async notesInAsset(
    assetId: number,
    indexer: AssetPageSource,
    programId: PublicKey,
    /// Vaults on this asset, whose share notes to find alongside value.
    vaultIds: number[] = []
  ): Promise<{ notes: OwnedAssetNote[]; leaves: string[]; notesHex: string[] }> {
    const { leaves, notes: notesHex, nullifiers } = await syncAsset(
      indexer,
      assetCache,
      programId.toBase58(),
      assetId
    );
    const notes = await poolWorker.assetScan(leaves, notesHex, nullifiers, programId.toBase58(), vaultIds);
    return { notes, leaves, notesHex };
  }

  /// Where someone else sends this wallet a note. Both halves are public.
  noteAddress(): Promise<{ notePubkey: string; viewPubkey: string }> {
    return poolWorker.noteAddress();
  }

  signStealth(
    index: number,
    message: Uint8Array,
    purpose?: StealthPurpose
  ): Promise<{ signature: Uint8Array; destination: string }> {
    return poolWorker.signStealth(index, message, purpose);
  }

  stealthWallets(
    indices: number[],
    purpose?: StealthPurpose
  ): Promise<{ index: number; destination: string; ephemeralPubkeyHex: string }[]> {
    return poolWorker.stealthWallets(indices, purpose);
  }
}
