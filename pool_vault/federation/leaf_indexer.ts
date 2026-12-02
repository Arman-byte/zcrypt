// Pool leaf indexer.

import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "fs";
import * as path from "path";
import bs58 from "bs58";
import { Connection, PublicKey, VersionedTransactionResponse } from "@solana/web3.js";

/// Anchor's account discriminator, the first 8 bytes of every account.
const DISCRIMINATOR_LEN = 8;

/// What one full page can weigh, with room to spare.
export const MAX_PAGE_BYTES = 1_500_000;

export const NOTE_CIPHERTEXT_LEN = 56;

export class LeafIndexerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const POOL_ASSET_TREE_DISCRIMINATOR = createHash("sha256").update("account:PoolAssetTree").digest().subarray(0, DISCRIMINATOR_LEN);
const TREE_ASSET_ID_OFFSET = DISCRIMINATOR_LEN;
const TREE_NEXT_INDEX_OFFSET = TREE_ASSET_ID_OFFSET + 1;

/// Anchor's tag for an `emit_cpi!` self-call (`EVENT_IX_TAG`, LE), then the event's own discriminator.
export const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");
export const JOIN_SPLIT_OUTPUTS_DISCRIMINATOR = createHash("sha256")
  .update("event:JoinSplitOutputs")
  .digest()
  .subarray(0, DISCRIMINATOR_LEN);
const EVENT_PAYLOAD_LEN = 1 + 4 + 64 + 64 + 2 * NOTE_CIPHERTEXT_LEN;

export interface IndexedNote {
  index: number;
  leaf: string;
  /// The 56 bytes this output's owner needs to open it, hex.
  note: string;
  /// The nullifier of the input paired with this output, hex.
  nullifier: string;
}

export interface AssetLeaves {
  assetId: number;
  leaves: IndexedNote[];
  total: number;
  fromIndex: number;
}

export interface JoinSplitOutputsEvent {
  assetId: number;
  firstLeafIndex: number;
  nullifiers: [Buffer, Buffer];
  commitments: [Buffer, Buffer];
  notes: [Buffer, Buffer];
}

/// Every `JoinSplitOutputs` event in a transaction.
export function parseJoinSplitOutputs(tx: VersionedTransactionResponse, programId: PublicKey): JoinSplitOutputsEvent[] {
  if (!tx.meta || tx.meta.err) return [];
  const message: any = tx.transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? undefined });
  const events: JoinSplitOutputsEvent[] = [];
  for (const group of tx.meta.innerInstructions ?? []) {
    for (const ix of group.instructions) {
      if (!keys.get(ix.programIdIndex)?.equals(programId)) continue;
      const data = Buffer.from(bs58.decode(ix.data));
      if (data.length !== 16 + EVENT_PAYLOAD_LEN) continue;
      if (!data.subarray(0, 8).equals(EVENT_IX_TAG)) continue;
      if (!data.subarray(8, 16).equals(JOIN_SPLIT_OUTPUTS_DISCRIMINATOR)) continue;
      let at = 16;
      const take = (n: number) => data.subarray(at, (at += n));
      const assetId = take(1)[0];
      const firstLeafIndex = take(4).readUInt32LE(0);
      events.push({
        assetId,
        firstLeafIndex,
        nullifiers: [take(32), take(32)],
        commitments: [take(32), take(32)],
        notes: [take(NOTE_CIPHERTEXT_LEN), take(NOTE_CIPHERTEXT_LEN)],
      });
    }
  }
  return events;
}

/// One leaf on disk: index u32 LE, commitment 32, note 56, nullifier 32.
const RECORD_LEN = 4 + 32 + NOTE_CIPHERTEXT_LEN + 32;

function encodeRecord(note: IndexedNote): Buffer {
  const out = Buffer.alloc(RECORD_LEN);
  out.writeUInt32LE(note.index, 0);
  Buffer.from(note.leaf, "hex").copy(out, 4);
  Buffer.from(note.note, "hex").copy(out, 36);
  Buffer.from(note.nullifier, "hex").copy(out, 36 + NOTE_CIPHERTEXT_LEN);
  return out;
}

function decodeRecord(data: Buffer, at: number): IndexedNote {
  return {
    index: data.readUInt32LE(at),
    leaf: data.subarray(at + 4, at + 36).toString("hex"),
    note: data.subarray(at + 36, at + 36 + NOTE_CIPHERTEXT_LEN).toString("hex"),
    nullifier: data.subarray(at + 36 + NOTE_CIPHERTEXT_LEN, at + RECORD_LEN).toString("hex"),
  };
}

const sameNote = (a: IndexedNote, b: IndexedNote) =>
  a.index === b.index && a.leaf === b.leaf && a.note === b.note && a.nullifier === b.nullifier;

/// The parts of `Connection` this uses, so tests can stand in for a chain.
export type LeafIndexerConnection = Pick<Connection, "getProgramAccounts" | "getSignaturesForAddress" | "getTransaction">;

interface AssetState {
  /// Finalized leaves, dense from 0, as persisted.
  finalized: IndexedNote[];
  /// Confirmed leaves past `finalized`, re-read every scan.
  tail: IndexedNote[];
}

const SIGNATURE_PAGE = 1_000;
const CURSOR_FILE = "cursor.json";

/// Whole assets, in insertion order, from an append cursor.
export class AssetLeafIndexer {
  private states = new Map<number, AssetState>();
  /// The newest finalized program transaction read, from which the next scan starts.
  private cursor: string | null = null;
  private loaded = false;
  private pending = new Map<string, JoinSplitOutputsEvent[]>();
  private lastRefresh = 0;
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly connection: LeafIndexerConnection,
    private readonly programId: PublicKey,
    private readonly options: {
      refreshIntervalMs?: number;
      maxPageSize?: number;
      /// Where the finalized leaves are kept.
      storeDir?: string;
      log?: (message: string) => void;
    } = {}
  ) {}

  private get refreshIntervalMs(): number {
    return this.options.refreshIntervalMs ?? 10_000;
  }

  private get maxPageSize(): number {
    return this.options.maxPageSize ?? 2_000;
  }

  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.scan().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async scan(): Promise<void> {
    if (!this.loaded) {
      this.load();
      this.loaded = true;
    }
    const trees = await this.connection.getProgramAccounts(this.programId, {
      filters: [{ memcmp: { offset: 0, bytes: bs58.encode(POOL_ASSET_TREE_DISCRIMINATOR) } }],
    });
    for (const { account } of trees) {
      const data = account.data as Buffer;
      if (data.length < TREE_NEXT_INDEX_OFFSET + 4) continue;
      if (!data.subarray(0, DISCRIMINATOR_LEN).equals(POOL_ASSET_TREE_DISCRIMINATOR)) continue;
      const assetId = data[TREE_ASSET_ID_OFFSET];
      const onChain = data.readUInt32LE(TREE_NEXT_INDEX_OFFSET);
      // More leaves kept than the chain has: a local stack that was reset, or a redeployed program.
      if ((this.states.get(assetId)?.finalized.length ?? 0) > onChain) {
        this.options.log?.(`asset ${assetId}: the kept leaves don't match the chain; rebuilding from its history`);
        this.reset();
      }
    }
    await this.follow();
    this.lastRefresh = Date.now();
  }

  private async follow(): Promise<void> {
    const signatures: { signature: string; err: unknown; confirmationStatus?: string }[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.connection.getSignaturesForAddress(
        this.programId,
        { until: this.cursor ?? undefined, before, limit: SIGNATURE_PAGE },
        "confirmed"
      );
      signatures.push(...page);
      if (page.length < SIGNATURE_PAGE) break;
      before = page[page.length - 1].signature;
    }
    signatures.reverse(); // oldest first

    const finalized: IndexedNote[][] = [];
    const tail: IndexedNote[][] = [];
    let cursor = this.cursor;
    let finalizedRun = true;
    for (const { signature, err, confirmationStatus } of signatures) {
      // Finality moves forward by slot, so the finalized transactions are a prefix of the oldest-first list.
      const isFinal = finalizedRun && confirmationStatus === "finalized";
      if (!isFinal) finalizedRun = false;
      if (err) {
        if (isFinal) cursor = signature;
        continue;
      }
      let events = this.pending.get(signature);
      if (!events) {
        const tx = await this.connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        if (!tx) break;
        events = parseJoinSplitOutputs(tx, this.programId);
        // A transaction a fork dropped is never listed again; this bounds what those leave behind.
        if (this.pending.size >= 10_000) this.pending.clear();
        this.pending.set(signature, events);
      }
      for (const event of events) {
        (isFinal ? finalized : tail)[event.assetId] ??= [];
        (isFinal ? finalized : tail)[event.assetId].push(...toNotes(event));
      }
      if (isFinal) {
        cursor = signature;
        this.pending.delete(signature);
      }
    }

    const added = new Map<number, IndexedNote[]>();
    for (const [assetId, notes] of finalized.entries()) {
      if (!notes) continue;
      const state = this.state(assetId);
      const extension = this.extend(assetId, state.finalized, notes);
      if (extension === null) {
        // The kept copy and the chain disagree about a leaf both have.
        this.options.log?.(`asset ${assetId}: a finalized leaf differs from the kept one; rebuilding from the chain's history`);
        this.reset();
        return;
      }
      added.set(assetId, extension);
    }
    this.persist(added, cursor);
    for (const [assetId, extension] of added) this.state(assetId).finalized.push(...extension);
    this.cursor = cursor;
    for (const [assetId, state] of this.states) state.tail = this.extend(assetId, state.finalized, tail[assetId] ?? []) ?? [];
  }

  private state(assetId: number): AssetState {
    let state = this.states.get(assetId);
    if (!state) {
      state = { finalized: [], tail: [] };
      this.states.set(assetId, state);
    }
    return state;
  }

  /// The leaves in `incoming` that continue `kept` densely, in index order.
  private extend(assetId: number, kept: IndexedNote[], incoming: IndexedNote[]): IndexedNote[] | null {
    const byIndex = new Map<number, IndexedNote>();
    for (const note of incoming) {
      if (note.index < kept.length) {
        if (!sameNote(kept[note.index], note)) return null;
        continue;
      }
      byIndex.set(note.index, note);
    }
    const added: IndexedNote[] = [];
    for (let i = kept.length; byIndex.has(i); i++) added.push(byIndex.get(i)!);
    if (added.length < byIndex.size) {
      this.options.log?.(`asset ${assetId}: leaf ${kept.length + added.length} is missing; serving up to it`);
    }
    return added;
  }

  private leavesFile(assetId: number): string {
    return path.join(this.options.storeDir!, `asset-${assetId}.leaves`);
  }

  private load(): void {
    const dir = this.options.storeDir;
    if (!dir || !existsSync(path.join(dir, CURSOR_FILE))) return;
    const saved = JSON.parse(readFileSync(path.join(dir, CURSOR_FILE), "utf8")) as { programId: string; signature: string | null };
    if (saved.programId !== this.programId.toBase58()) return this.reset();
    for (const file of readdirSync(dir)) {
      const match = /^asset-(\d+)\.leaves$/.exec(file);
      if (!match) continue;
      const state = this.state(Number(match[1]));
      const data = readFileSync(path.join(dir, file));
      for (let at = 0; at + RECORD_LEN <= data.length; at += RECORD_LEN) {
        const note = decodeRecord(data, at);
        // Written densely and in order; anything else is a damaged file.
        if (note.index !== state.finalized.length) return this.reset();
        state.finalized.push(note);
      }
    }
    this.cursor = saved.signature;
  }

  private persist(added: Map<number, IndexedNote[]>, cursor: string | null): void {
    const dir = this.options.storeDir;
    if (!dir) return;
    if (cursor === this.cursor && [...added.values()].every((notes) => notes.length === 0)) return;
    mkdirSync(dir, { recursive: true });
    for (const [assetId, notes] of added) {
      if (notes.length > 0) appendFileSync(this.leavesFile(assetId), Buffer.concat(notes.map(encodeRecord)));
    }
    const tmp = path.join(dir, `${CURSOR_FILE}.tmp`);
    writeFileSync(tmp, JSON.stringify({ programId: this.programId.toBase58(), signature: cursor }));
    renameSync(tmp, path.join(dir, CURSOR_FILE));
  }

  /// Forgets everything kept, so the next scan reads the whole history again.
  private reset(): void {
    const dir = this.options.storeDir;
    if (dir && existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        if (/^asset-\d+\.leaves$/.test(file) || file === CURSOR_FILE) rmSync(path.join(dir, file), { force: true });
      }
    }
    this.states.clear();
    this.pending.clear();
    this.cursor = null;
  }

  private async refreshIfStale(): Promise<void> {
    if (Date.now() - this.lastRefresh >= this.refreshIntervalMs) await this.refresh();
  }

  private served(assetId: number): IndexedNote[] | undefined {
    const state = this.states.get(assetId);
    if (!state) return undefined;
    return state.tail.length === 0 ? state.finalized : state.finalized.concat(state.tail);
  }

  async assetLeaves(assetId: number, fromIndex = 0): Promise<AssetLeaves> {
    if (!Number.isInteger(assetId) || assetId < 0 || assetId > 255) {
      throw new LeafIndexerError(400, "assetId must be an integer in 0..255");
    }
    if (!Number.isInteger(fromIndex) || fromIndex < 0) {
      throw new LeafIndexerError(400, "fromIndex must be a non-negative integer");
    }
    await this.refreshIfStale();

    const all = this.served(assetId);
    if (all === undefined || all.length === 0) throw new LeafIndexerError(404, `unknown asset ${assetId}`);
    return {
      assetId,
      fromIndex,
      total: all.length,
      leaves: all.slice(fromIndex, fromIndex + this.maxPageSize),
    };
  }

  async assets(): Promise<{ assetId: number; total: number }[]> {
    await this.refreshIfStale();
    return [...this.states.keys()]
      .map((assetId) => ({ assetId, total: this.served(assetId)?.length ?? 0 }))
      .filter(({ total }) => total > 0)
      .sort((a, b) => a.assetId - b.assetId);
  }
}

function toNotes(event: JoinSplitOutputsEvent): IndexedNote[] {
  return [0, 1].map((i) => ({
    index: event.firstLeafIndex + i,
    leaf: event.commitments[i].toString("hex"),
    note: event.notes[i].toString("hex"),
    nullifier: event.nullifiers[i].toString("hex"),
  }));
}
