// Bringing this browser's copy of an ASSET up to date.

export interface AssetPage {
  leaves: { index: number; leaf: string; note: string; nullifier: string }[];
  total: number;
}

export interface AssetPageSource {
  assetLeaves(assetId: number, fromIndex: number): Promise<AssetPage>;
}

export interface CachedAsset {
  leavesHex: string;
  /// The encrypted notes, same order, same packing.
  notesHex: string;
  /// Each leaf's paired input nullifier, hex, same order, same packing.
  nullifiersHex: string;
}

export interface AssetCacheStore {
  read(programId: string, assetId: number): Promise<CachedAsset | null>;
  write(programId: string, assetId: number, asset: CachedAsset): Promise<void>;
}

const LEAF_CHARS = 64;
const NULLIFIER_CHARS = 64;
/// 56 bytes, hex.
const NOTE_CHARS = 112;

/// How far back a sync asks from, relative to what this browser already holds.
export const CURSOR_BUCKET = 1_000;

function unpack(packed: string, width: number): string[] {
  const out: string[] = [];
  for (let at = 0; at + width <= packed.length; at += width) out.push(packed.slice(at, at + width));
  return out;
}

export const unpackAssetLeaves = (leavesHex: string) => unpack(leavesHex, LEAF_CHARS);
export const unpackAssetNotes = (notesHex: string) => unpack(notesHex, NOTE_CHARS);
export const unpackAssetNullifiers = (nullifiersHex: string) => unpack(nullifiersHex, NULLIFIER_CHARS);

export interface SyncedAssetLeaves {
  leaves: string[];
  notes: string[];
  nullifiers: string[];
  fetched: number;
  fromCache: number;
}

export async function syncAsset(
  source: AssetPageSource,
  store: AssetCacheStore,
  programId: string,
  assetId: number
): Promise<SyncedAssetLeaves> {
  const cached = await store.read(programId, assetId).catch(() => null);
  let leaves = cached ? unpackAssetLeaves(cached.leavesHex) : [];
  let notes = cached ? unpackAssetNotes(cached.notesHex) : [];
  // A cached copy without nullifiers is rebuilt.
  let nullifiers = cached?.nullifiersHex ? unpackAssetNullifiers(cached.nullifiersHex) : [];
  const fromCache = leaves.length;
  let fetched = 0;

  if (notes.length !== leaves.length || nullifiers.length !== leaves.length) {
    leaves = [];
    notes = [];
    nullifiers = [];
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let cursor = Math.floor(leaves.length / CURSOR_BUCKET) * CURSOR_BUCKET;
    let stale = false;
    for (;;) {
      const page = await source.assetLeaves(assetId, cursor);
      if (page.total < leaves.length) {
        stale = true;
        break;
      }
      for (const entry of page.leaves) {
        fetched++;
        if (entry.index < leaves.length) {
          // The overlap is how the cached copy is checked against the server.
          if (leaves[entry.index] !== entry.leaf) {
            stale = true;
            break;
          }
          continue;
        }
        if (entry.index !== leaves.length) {
          throw new Error(`the indexer skipped from ${leaves.length} to ${entry.index} in asset ${assetId}`);
        }
        leaves.push(entry.leaf);
        notes.push(entry.note);
        nullifiers.push(entry.nullifier);
      }
      if (stale) break;
      cursor = leaves.length;
      if (page.leaves.length === 0 || leaves.length >= page.total) break;
    }
    if (!stale) break;
    leaves = [];
    notes = [];
    nullifiers = [];
    fetched = 0;
  }

  await store
    .write(programId, assetId, { leavesHex: leaves.join(""), notesHex: notes.join(""), nullifiersHex: nullifiers.join("") })
    .catch(() => undefined);
  return { leaves, notes, nullifiers, fetched, fromCache };
}
