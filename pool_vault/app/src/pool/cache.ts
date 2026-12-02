// The pool as this browser last saw it, kept so a visit doesn't re-download the whole thing.

import type { AssetCacheStore, CachedAsset } from "./asset_sync";

const DB_NAME = "private-liquidity-pool";
const DB_VERSION = 1;
const STORE = "tiers";

async function open(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      return resolve(null);
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T | null> {
  const db = await open();
  if (!db) return null;
  try {
    return await new Promise<T | null>((resolve) => {
      const transaction = db.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => resolve(null);
      transaction.onabort = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const assetKeyFor = (programId: string, assetId: number) => `${programId}:asset:${assetId}`;

export const assetCache: AssetCacheStore = {
  read: (programId, assetId) =>
    withStore<CachedAsset>("readonly", (store) => store.get(assetKeyFor(programId, assetId))),
  write: async (programId, assetId, asset) => {
    await withStore("readwrite", (store) => store.put(asset, assetKeyFor(programId, assetId)));
  },
};
