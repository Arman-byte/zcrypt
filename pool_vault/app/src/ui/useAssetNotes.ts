import { useCallback, useEffect, useState } from "react";
import { Connection, PublicKey } from "@solana/web3.js";
import { IndexerClient } from "../api/indexer";
import { LiquidityVaultView, readLiquidityVaults } from "../api/chain";
import { Session } from "../pool/session";
import type { OwnedAssetNote } from "../pool/work";

export interface AssetScan {
  notes: OwnedAssetNote[];
  leaves: string[];
  notesHex: string[];
  vaults: LiquidityVaultView[];
}

export function useAssetNotes({
  session,
  connection,
  programId,
  indexer,
  assetId,
}: {
  session: Session;
  connection: Connection;
  programId: PublicKey;
  indexer: IndexerClient;
  assetId: number;
}) {
  const [notes, setNotes] = useState<OwnedAssetNote[] | null>(null);
  const [leaves, setLeaves] = useState<{ leaves: string[]; notesHex: string[] }>({ leaves: [], notesHex: [] });
  const [vaults, setVaults] = useState<LiquidityVaultView[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const scan = useCallback(async (): Promise<AssetScan> => {
    setScanning(true);
    setScanError(null);
    try {
      const onAsset = (await readLiquidityVaults(connection, programId).catch(() => [])).filter(
        (vault) => vault.assetId === assetId
      );
      const found = await session.notesInAsset(
        assetId,
        indexer,
        programId,
        onAsset.map((vault) => vault.vaultId)
      );
      setVaults(onAsset);
      setNotes(found.notes);
      setLeaves({ leaves: found.leaves, notesHex: found.notesHex });
      return { notes: found.notes, leaves: found.leaves, notesHex: found.notesHex, vaults: onAsset };
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setScanning(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, assetId, indexer, programId, connection.rpcEndpoint]);

  useEffect(() => {
    scan().catch(() => undefined);
  }, [scan]);

  return { notes, leaves, vaults, scanning, scanError, scan };
}
