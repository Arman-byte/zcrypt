// Client for the leaf indexer (federation/leaf_indexer_server.ts).

import { reachable, unreachable } from "./relayer";

export class IndexerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class IndexerClient implements AssetLeafSource {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  async assets(): Promise<AssetSummary[]> {
    try {
      const { assets } = (await this.get("/v1/assets")) as { assets: AssetSummary[] };
      return assets;
    } catch (err) {
      // An indexer that serves no assets yet answers 404.
      if (err instanceof IndexerError && err.status === 404) return [];
      throw err;
    }
  }

  /// One page of an asset, from `fromIndex`.
  async assetLeaves(assetId: number, fromIndex = 0): Promise<AssetPage> {
    try {
      return (await this.get(`/v1/asset-leaves?asset=${assetId}&fromIndex=${fromIndex}`)) as AssetPage;
    } catch (err) {
      if (err instanceof IndexerError && err.status === 404) return { leaves: [], total: 0 };
      throw err;
    }
  }

  private async get(path: string): Promise<unknown> {
    const response = await reachable(
      "indexer",
      `${this.baseUrl}${path}`,
      (status, message) => new IndexerError(status, message),
      () => this.fetchImpl(`${this.baseUrl}${path}`, { credentials: "omit", referrerPolicy: "no-referrer" })
    );
    const text = await response.text();
    let parsed: any;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new IndexerError(response.status, `the indexer answered with something that isn't JSON (HTTP ${response.status})`);
    }
    if (!response.ok) throw new IndexerError(response.status, parsed?.error ?? unreachable(response.status, "indexer"));
    return parsed;
  }
}

export interface AssetSummary {
  assetId: number;
  total: number;
}

export interface AssetPage {
  leaves: {
    index: number;
    leaf: string;
    /// The 56-byte encrypted note, hex.
    note: string;
    /// The nullifier, hex, of the input spent alongside this leaf's creation.
    nullifier: string;
  }[];
  total: number;
}

/// Whole assets from an append cursor, never a question about one note.
export interface AssetLeafSource {
  assetLeaves(assetId: number, fromIndex: number): Promise<AssetPage>;
}
