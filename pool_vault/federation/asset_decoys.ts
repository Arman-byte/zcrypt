// Cover traffic for the asset pools.

import { createHash, randomInt } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

import type { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import {
  AssetLeafSource,
  JoinSplitProvingArtifacts,
  NoteAddress,
  NoteViewingKey,
  deriveNoteAddress,
  splPoolAssetPda,
} from "../scripts/join_split";
import { JoinSplitRequestBody, buildJoinSplitRequest } from "../scripts/join_split_request";
import { noteSeedFromKeypair } from "../scripts/note_derivation";
import { commonSizeUnits } from "../scripts/common_sizes";
import { MINTS } from "../scripts/markets/addresses";
import { OpAction } from "./op_payload";
import { OwnAssetNotes, OwnAssetState, OwnedLeaf, shieldToSelf } from "./own_notes";

/// Domain separator for the relayer's cover-note key.
const COVER_SEED_DST = "zpool-cover-asset-seed-v1";

const HOUR_MS = 3_600_000n;
const BPS = 10_000n;
/// Half of every outflow window is the users' alone, by default.
export const DEFAULT_USER_RESERVE_BPS = 5_000;
const SPENDING_TIMEOUT_MS = 5 * 60_000;

type ProgramCalls = { account: any; methods: any };

export interface AssetDecoySource {
  /// Whether this source makes cover for `id`: an asset with a cover budget.
  handles(id: number): boolean;
  nextOp(assetId: number): Promise<JoinSplitRequestBody | null>;
}

export interface CoverAsset {
  assetId: number;
  /// The common sizes, in base units — `owed` is one of these plus the fee.
  sizes: bigint[];
  /// Most cover this asset may spend in an hour, in base units.
  coverPerHour: bigint;
}

export interface AssetDecoyOptions {
  connection: Connection;
  program: anchor.Program<SolZcashBridge>;
  wallet: Keypair;
  leaves: AssetLeafSource;
  assets: CoverAsset[];
  fee: (assetId: number) => Promise<bigint> | bigint;
  /// The submission window, so the bucket can hold a couple of windows' worth.
  windowMs: number;
  userReserveBps?: number;
  now?: () => number;
  random?: (maxExclusive: number) => number;
  artifacts?: JoinSplitProvingArtifacts;
  log?: (message: string) => void;
}

/// The asset's outflow limit as the program keeps it.
export interface OutflowLimit {
  maxOutflowPerWindow: bigint;
  windowSeconds: number;
  windowStart: number;
  windowOutflow: bigint;
}

/// Whether one more cover of `owed` may go out, and if not, why.
export function coverRefusal(args: {
  owed: bigint;
  bucket: bigint;
  limit: OutflowLimit;
  coverInWindow: bigint;
  nowSeconds: number;
  userReserveBps: number;
}): string | null {
  if (args.owed > args.bucket) return "the hourly cover budget is spent for now";
  const expired = args.nowSeconds >= args.limit.windowStart + args.limit.windowSeconds;
  const outflow = expired ? 0n : args.limit.windowOutflow;
  const cap = (args.limit.maxOutflowPerWindow * (BPS - BigInt(args.userReserveBps))) / BPS;
  if (outflow + args.coverInWindow + args.owed > cap) {
    return "the asset's outflow window is near its limit — the rest is kept for users";
  }
  return null;
}

interface CoverState {
  /// Leaf index → when a cover took it.
  spending: Map<number, number>;
  bucket: bigint;
  bucketAt: number;
  /// Covers made since the program's outflow window opened.
  coverWindowStart: number;
  coverInWindow: bigint;
}

export class AssetDecoys implements AssetDecoySource {
  static create(options: Omit<AssetDecoyOptions, "program">): AssetDecoys {
    return new AssetDecoys({ ...options, program: relayerProgram(options.connection, options.wallet) });
  }

  private readonly assets = new Map<number, CoverAsset>();
  private readonly states = new Map<number, CoverState>();
  private readonly notes: OwnAssetNotes;
  private viewing: Promise<NoteViewingKey>;
  private compliancePubkey: Buffer | null = null;

  constructor(private readonly options: AssetDecoyOptions) {
    for (const asset of options.assets) {
      if (asset.sizes.length === 0) throw new Error(`asset ${asset.assetId} has no common sizes to cover with`);
      this.assets.set(asset.assetId, asset);
    }
    const seed = createHash("sha512")
      .update(Buffer.concat([Buffer.from(COVER_SEED_DST), noteSeedFromKeypair(options.wallet)]))
      .digest();
    this.viewing = deriveNoteAddress(seed);
    this.notes = new OwnAssetNotes({ programId: options.program.programId, leaves: options.leaves, viewing: this.viewing });
  }

  handles(id: number): boolean {
    return this.assets.has(id);
  }

  async address(): Promise<NoteAddress> {
    return (await this.viewing).address;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private get program(): ProgramCalls {
    return this.options.program as unknown as ProgramCalls;
  }

  async nextOp(assetId: number): Promise<JoinSplitRequestBody | null> {
    const asset = this.assets.get(assetId);
    if (!asset) return null;
    const state = this.coverState(assetId);
    const synced = await this.notes.sync(assetId);
    const fee = BigInt(await this.options.fee(assetId));

    const size = asset.sizes[(this.options.random ?? randomInt)(asset.sizes.length)];
    const owed = size + fee;

    this.refill(asset, state, fee);
    const limit = await this.outflowLimit(assetId);
    if (state.coverWindowStart !== limit.windowStart) {
      state.coverWindowStart = limit.windowStart;
      state.coverInWindow = 0n;
    }
    const refusal = coverRefusal({
      owed,
      bucket: state.bucket,
      limit,
      coverInWindow: state.coverInWindow,
      nowSeconds: Math.floor(this.now() / 1000),
      userReserveBps: this.options.userReserveBps ?? DEFAULT_USER_RESERVE_BPS,
    });
    if (refusal) {
      this.options.log?.(`asset ${assetId}: no cover this slot — ${refusal}`);
      return null;
    }

    const inputs = coverInputs(this.usable(synced, state, 1n), owed);
    if (!inputs) {
      this.options.log?.(`asset ${assetId}: the cover float has no note, or pair of notes, of ${owed} or more — top it up`);
      return null;
    }

    const body = await buildJoinSplitRequest(
      { assetId, inputs: inputs.map((input) => ({ note: input.note, leafIndex: input.leafIndex })), tree: synced.tree },
      {
        viewing: await this.viewing,
        intent: { action: OpAction.Cover },
        compliancePublicKey: await this.compliance(),
        relayer: this.options.wallet.publicKey,
        fee,
        owed,
        artifacts: this.options.artifacts,
      }
    );
    for (const input of inputs) state.spending.set(input.leafIndex, this.now());
    state.bucket -= owed;
    state.coverInWindow += owed;
    return body;
  }

  async maintain(assetId: number, target: { notes: number; noteValue: bigint }): Promise<number> {
    const asset = this.assets.get(assetId);
    if (!asset) return 0;
    const largest = largestCover(asset.sizes, BigInt(await this.options.fee(assetId)));
    if (target.noteValue * 2n < largest) {
      throw new Error(`asset ${assetId}: two float notes of ${target.noteValue} can't pay the largest cover (${largest})`);
    }
    // Full float notes: what each purchase adds.
    const full = target.noteValue < largest ? target.noteValue : largest;
    let state = await this.notes.sync(assetId);
    const missing = target.notes - this.usable(state, this.coverState(assetId), full).length;
    let added = 0;
    for (let i = 0; i < missing; i++) {
      const ownedBefore = state.owned.length;
      try {
        await shieldToSelf({
          program: this.options.program,
          wallet: this.options.wallet,
          viewing: await this.viewing,
          tree: state.tree,
          assetId,
          amount: target.noteValue,
          // A float note must be worth `noteValue` itself, deposit fee or not.
          feeOnTop: true,
          artifacts: this.options.artifacts,
        });
      } catch (err) {
        this.options.log?.(
          `asset ${assetId}: could not add note ${added + 1} of ${missing} to the cover float: ` +
            `${err instanceof Error ? err.message : String(err)}`
        );
        break;
      }
      added++;
      const caught = await this.notes.syncPast(assetId, ownedBefore);
      if (!caught) {
        this.options.log?.(`asset ${assetId}: the indexer doesn't show the new cover-float note yet — the next upkeep carries on`);
        break;
      }
      state = caught;
    }
    if (added > 0) this.options.log?.(`asset ${assetId}: added ${added} note(s) to the cover float`);
    return added;
  }

  async floatStatus(assetId: number): Promise<{ notes: number; value: bigint }> {
    const notes = this.usable(await this.notes.sync(assetId), this.coverState(assetId), 1n);
    return { notes: notes.length, value: notes.reduce((sum, leaf) => sum + leaf.note.amount, 0n) };
  }

  private usable(synced: OwnAssetState, state: CoverState, atLeast: bigint): OwnedLeaf[] {
    const now = this.now();
    for (const [leafIndex, at] of state.spending) {
      if (now - at > SPENDING_TIMEOUT_MS) state.spending.delete(leafIndex);
    }
    return this.notes.unspent(synced).filter((leaf) => leaf.note.amount >= atLeast && !state.spending.has(leaf.leafIndex));
  }

  private coverState(assetId: number): CoverState {
    let state = this.states.get(assetId);
    if (!state) {
      // The bucket is filled on first use (`refill`), once the fee is known.
      state = { spending: new Map(), bucket: -1n, bucketAt: 0, coverWindowStart: -1, coverInWindow: 0n };
      this.states.set(assetId, state);
    }
    return state;
  }

  private refill(asset: CoverAsset, state: CoverState, fee: bigint): void {
    const now = this.now();
    const capacity = this.capacity(asset, fee);
    // Full the first time, so the windows right after a restart are covered.
    if (state.bucket < 0n) {
      state.bucket = capacity;
      state.bucketAt = now;
      return;
    }
    const accrued = (asset.coverPerHour * BigInt(Math.max(0, now - state.bucketAt))) / HOUR_MS;
    state.bucket = state.bucket + accrued > capacity ? capacity : state.bucket + accrued;
    state.bucketAt = now;
  }

  private capacity(asset: CoverAsset, fee: bigint): bigint {
    const windows = (asset.coverPerHour * BigInt(this.options.windowMs) * 2n) / HOUR_MS;
    const largest = largestCover(asset.sizes, fee);
    return windows > largest ? windows : largest;
  }

  private async outflowLimit(assetId: number): Promise<OutflowLimit> {
    const account = await this.program.account.splPoolAsset.fetch(splPoolAssetPda(this.options.program.programId, assetId));
    const limits = account.limits;
    return {
      maxOutflowPerWindow: BigInt(limits.maxOutflowPerWindow.toString()),
      windowSeconds: Number(limits.windowSeconds.toString()),
      windowStart: Number(limits.windowStart.toString()),
      windowOutflow: BigInt(limits.windowOutflow.toString()),
    };
  }

  private async compliance(): Promise<Buffer> {
    if (!this.compliancePubkey) {
      const config = await this.program.account.solFederationConfig.fetch(
        PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], this.options.program.programId)[0]
      );
      this.compliancePubkey = Buffer.from(config.complianceViewingPubkey);
    }
    return this.compliancePubkey;
  }
}

export function relayerProgram(connection: Connection, wallet: Keypair): anchor.Program<SolZcashBridge> {
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(wallet), { commitment: "confirmed" });
  const idl = JSON.parse(readFileSync(join(__dirname, "..", "target", "idl", "sol_zcash_bridge.json"), "utf8"));
  return new anchor.Program<SolZcashBridge>(idl, provider);
}

/// The tokens cover knows the common sizes of, by mint.
const COVER_TOKENS = [
  { mint: MINTS.zec, label: "ZEC", decimals: 8 },
  { mint: MINTS.wsol, label: "SOL", decimals: 9 },
  { mint: MINTS.usdc, label: "USDC", decimals: 6 },
];

export async function coverSizesFor(
  program: anchor.Program<SolZcashBridge>,
  assetIds: number[]
): Promise<Map<number, { label: string; sizes: bigint[] } | string>> {
  const out = new Map<number, { label: string; sizes: bigint[] } | string>();
  for (const assetId of assetIds) {
    const account = await (program as unknown as ProgramCalls).account.splPoolAsset.fetch(
      splPoolAssetPda(program.programId, assetId)
    );
    const token = COVER_TOKENS.find((t) => t.mint.equals(account.mint));
    out.set(assetId, token ? { label: token.label, sizes: commonSizeUnits(token.label, token.decimals) } : `no common sizes for mint ${account.mint.toBase58()}`);
  }
  return out;
}

export function coverInputs<T extends { note: { amount: bigint } }>(notes: T[], owed: bigint): T[] | null {
  const sorted = [...notes].sort((a, b) => (a.note.amount < b.note.amount ? -1 : a.note.amount > b.note.amount ? 1 : 0));
  const single = sorted.find((n) => n.note.amount >= owed);
  if (single) return [single];
  let best: [T, T] | null = null;
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const sum = sorted[i].note.amount + sorted[j].note.amount;
      if (sum >= owed && (best === null || sum < best[0].note.amount + best[1].note.amount)) best = [sorted[i], sorted[j]];
    }
  }
  return best;
}

export function largestCommonSize(sizes: bigint[]): bigint {
  return sizes.reduce((a, b) => (a > b ? a : b));
}

export function largestCover(sizes: bigint[], fee: bigint): bigint {
  return sizes.reduce((a, b) => (a > b ? a : b)) + fee;
}

