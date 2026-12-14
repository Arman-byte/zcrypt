import * as anchor from "@coral-xyz/anchor";
import { readFileSync } from "fs";
import * as path from "path";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { Zcrypt } from "../target/types/zcrypt";
import { NOTE_CIPHERTEXT_LEN } from "../scripts/join_split";
import {
  joinSplitExtDataHash,
  bucketHolds,
  eventAuthorityPda,
  nullifierBucketPda,
  joinSplitOpRecordPda,
  poolAssetTreePda,
  publicAmountField,
  splPoolAssetPda,
} from "../scripts/join_split";
import { shieldedPayloadHash } from "../scripts/sol_pool";
import { JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN } from "./op_payload";
import { JoinSplitProofVerifier } from "./proof_check";
import { ConstantRateSubmitter, LaneWindow, SendOp, SubmissionRefused } from "./submitter";
import type { KeyObject } from "crypto";
import { decryptComplianceEnvelope } from "../scripts/stealth";
import { liquidityVaultPda, vaultConversionRate, vaultOpExtDataHash, vaultOpRecordPda } from "../scripts/vault_op";
import { decodeVaultOpIntent, openVaultOp, NOTE_TYPE_VALUE } from "./vault_netting";
import type { VaultDecoySource } from "./vault_decoys";
import type { AssetDecoySource } from "./asset_decoys";

export class RelayerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const MAX_U64 = 18_446_744_073_709_551_615n;

function bytes(value: unknown, length: number, field: string): number[] {
  if (!Array.isArray(value) || value.length !== length || !value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new RelayerError(400, `${field} must be ${length} bytes`);
  }
  return value as number[];
}

function u64(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value) || BigInt(value) > MAX_U64) {
    throw new RelayerError(400, `${field} must be a u64 decimal string`);
  }
  return BigInt(value);
}

/// Exactly two byte arrays of `length`.
function pair(value: unknown, length: number, field: string): number[][] {
  if (!Array.isArray(value) || value.length !== 2) throw new RelayerError(400, `${field} must be two entries`);
  return value.map((entry, i) => bytes(entry, length, `${field}[${i}]`));
}

/// An asset, vault or note-type id: one byte on chain.
function idByte(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 255) {
    throw new RelayerError(400, `${field} must be 0-255`);
  }
  return value as number;
}

function decodeProvedOp(body: any) {
  const root = bytes(body.root, 32, "root");
  const nullifiers = pair(body.nullifiers, 32, "nullifiers");
  const commitments = pair(body.commitments, 32, "commitments");
  return {
    notes: pair(body.notes, NOTE_CIPHERTEXT_LEN, "notes"),
    ephemeralPubkey: bytes(body.ephemeralPubkey, 32, "ephemeralPubkey"),
    iv: bytes(body.iv, 12, "iv"),
    tag: bytes(body.tag, 16, "tag"),
    ciphertext: bytes(body.ciphertext, JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN, "ciphertext"),
    encoded: {
      root,
      nullifiers,
      commitments,
      proofA: bytes(body.proofA, 64, "proofA"),
      proofB: bytes(body.proofB, 128, "proofB"),
      proofC: bytes(body.proofC, 64, "proofC"),
    },
  };
}

/// Turns simulation logs into a short, safe reason (the Anchor error name).
function rejection(logs: string[] | null | undefined, fallback: string): RelayerError {
  const anchorError = (logs ?? []).map((line) => /Error Code: (\w+)/.exec(line)?.[1]).find(Boolean);
  // Spent between our own check and the send: the same answer as the check.
  if (anchorError === "NullifierAlreadySpent") return new RelayerError(409, "this note has already been spent");
  return new RelayerError(400, `transaction rejected: ${anchorError ?? fallback}`);
}

const computeBudget = (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units });

const UNKNOWN_ROOT = "transaction rejected: UnknownMerkleRoot (if you just synced, retry in a few seconds)";
const SPENT_NULLIFIER_MEMORY = 100_000;

export class Relayer {
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private readonly roots = new Map<string, { at: number; roots: Set<string> }>();
  private readonly rootRefreshes = new Map<string, Promise<Set<string>>>();
  private readonly inFlight = new Set<string>();
  private readonly spent = new Set<string>();
  /// Where a slow send says where its time went; the submission log, if any.
  private log: ((message: string) => void) | null = null;

  /// Set when this relayer submits at a constant rate.
  private submitter: ConstantRateSubmitter | null = null;
  /// Cover for the asset windows (asset_decoys.ts).
  private assetDecoys: AssetDecoySource | null = null;
  private submission: { assets: number[]; opsPerWindow: number; windowMs: number } | null = null;
  /// Assets whose fee `/v1/info` publishes: the ones this relayer serves.
  private feeAssets: number[] = [];
  private vaultOps: { operator: Keypair; intentKey: KeyObject } | null = null;
  private vaultSubmitter: ConstantRateSubmitter | null = null;
  private vaultDecoys: VaultDecoySource | null = null;

  private constructor(
    private readonly program: anchor.Program<Zcrypt>,
    private readonly wallet: Keypair,
    private readonly minFee: (assetId: number) => bigint,
    private readonly joinSplitVerifier: JoinSplitProofVerifier,
    private readonly cacheMs: number,
    private readonly rootRefreshMs: number,
    private readonly now: () => number
  ) {}

  static create(options: {
    connection: Connection;
    wallet: Keypair;
    /// Minimum fee an operation must pay this relayer, in the asset token's base units.
    minFee?: (assetId: number) => bigint;
    /// Assets to publish a fee for in `/v1/info`.
    feeAssets?: number[];
    /// Verifies spend proofs locally before any RPC call.
    joinSplitVerifier?: JoinSplitProofVerifier;
    /// How long lookups (lookup tables) are cached.
    cacheMs?: number;
    /// Minimum time between re-reads of an asset's Merkle roots when a proof names a root the cache lacks.
    rootRefreshMs?: number;
    now?: () => number;
    /// Enables `/v1/vault-op`.
    vaultOps?: {
      operator: Keypair;
      intentKey: KeyObject;
      /// Without it, a vault operation goes out on arrival and its timing is public.
      submission?: {
        vaults: number[];
        opsPerWindow: number;
        windowMs: number;
        maxQueued?: number;
        decoys?: VaultDecoySource;
        shuffle?: <T>(items: T[]) => T[];
        log?: (message: string) => void;
      };
    };
    /// Constant-rate submission.
    submission?: {
      assets: number[];
      opsPerWindow: number;
      windowMs: number;
      maxQueued?: number;
      assetDecoys?: AssetDecoySource;
      shuffle?: <T>(items: T[]) => T[];
      log?: (message: string) => void;
    };
  }): Relayer {
    const provider = new anchor.AnchorProvider(options.connection, new anchor.Wallet(options.wallet), { commitment: "confirmed" });
    const idl = JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "zcrypt.json"), "utf8"));
    const relayer = new Relayer(
      new anchor.Program<Zcrypt>(idl, provider),
      options.wallet,
      options.minFee ?? (() => 0n),
      options.joinSplitVerifier ?? new JoinSplitProofVerifier(),
      options.cacheMs ?? 60_000,
      options.rootRefreshMs ?? 2_000,
      options.now ?? Date.now
    );
    relayer.feeAssets = options.feeAssets ?? options.submission?.assets ?? [];
    relayer.log = options.submission?.log ?? options.vaultOps?.submission?.log ?? null;
    relayer.vaultOps = options.vaultOps ? { operator: options.vaultOps.operator, intentKey: options.vaultOps.intentKey } : null;
    const vaultRate = options.vaultOps?.submission;
    const assetLanes = options.submission?.assets.length ?? 0;
    const lanes = assetLanes + (vaultRate?.vaults.length ?? 0);
    if (vaultRate) {
      const { decoys, vaults, ...rate } = vaultRate;
      relayer.vaultDecoys = decoys ?? null;
      relayer.vaultSubmitter = new ConstantRateSubmitter({
        ...rate,
        lanes: vaults,
        stagger: { first: assetLanes, total: lanes },
        label: "vault",
        decoy: (vaultId) => relayer.buildVaultDecoy(vaultId),
        // On each vault's own window, so a slot never lands in the seal.
        windowOf: (vaultId) => relayer.vaultWindow(vaultId),
        now: relayer.now,
      });
    }
    if (options.submission) {
      const { assetDecoys, assets, ...rate } = options.submission;
      relayer.assetDecoys = assetDecoys ?? null;
      relayer.submission = { assets, opsPerWindow: rate.opsPerWindow, windowMs: rate.windowMs };
      relayer.submitter = new ConstantRateSubmitter({
        ...rate,
        lanes: assets,
        stagger: { first: 0, total: lanes },
        decoy: (assetId) => relayer.buildDecoy(assetId),
        // Before a cover source is attached nothing is known to be uncovered, so a short window still says so.
        hasCover: (assetId) => relayer.assetDecoys?.handles(assetId) ?? true,
      });
    }
    return relayer;
  }

  /// Gives the relayer its cover source after construction.
  attachAssetDecoys(decoys: AssetDecoySource): void {
    this.assetDecoys = decoys;
  }

  /// Starts and stops the submission windows.
  startSubmitting(): void {
    this.submitter?.start();
    this.vaultSubmitter?.start();
  }

  stopSubmitting(): void {
    this.submitter?.stop();
    this.vaultSubmitter?.stop();
  }

  /// Runs one window now, for tests and for an operator draining the queue before a shutdown.
  async runSubmissionWindow(): Promise<void> {
    await Promise.all([this.submitter?.runWindow(), this.vaultSubmitter?.runWindow()]);
  }

  private async buildVaultDecoy(vaultId: number): Promise<SendOp | null> {
    if (!this.vaultDecoys) return null;
    const body = await this.vaultDecoys.nextOp(vaultId);
    if (!body) return null;
    return this.prepareVaultOp(body);
  }

  private async buildDecoy(assetId: number): Promise<SendOp | null> {
    if (!this.assetDecoys?.handles(assetId)) return null;
    const body = await this.assetDecoys.nextOp(assetId);
    return body ? this.prepareJoinSplit(body, { queue: false }) : null;
  }

  private get connection(): Connection {
    return this.program.provider.connection;
  }

  private pda(...seeds: Buffer[]): PublicKey {
    return PublicKey.findProgramAddressSync(seeds, this.program.programId)[0];
  }

  /// Caches `load` for `cacheMs`.
  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.cacheMs) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: this.now(), value });
    value.catch((err) => {
      if (!(err instanceof RelayerError)) this.cache.delete(key);
    });
    return value;
  }

  private rememberSpent(key: string): void {
    this.spent.add(key);
    if (this.spent.size > SPENT_NULLIFIER_MEMORY) this.spent.delete(this.spent.values().next().value as string);
  }

  info() {
    return {
      programId: this.program.programId.toBase58(),
      relayer: this.wallet.publicKey.toBase58(),
      // What a client should expect to wait, and on which assets.
      submission: this.submission,
      // What this relayer charges, per asset, in the asset's own base units.
      fees: this.feeAssets.map((assetId) => ({ assetId, minFeeBaseUnits: this.minFee(assetId).toString() })),
    };
  }

  private async submit(instructions: TransactionInstruction[]): Promise<string> {
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: this.wallet.publicKey, blockhash, lastValidBlockHeight }).add(...instructions);
    tx.sign(this.wallet);
    const simulation = await this.connection.simulateTransaction(tx);
    if (simulation.value.err) throw rejection(simulation.value.logs, JSON.stringify(simulation.value.err));
    const signature = await this.connection.sendRawTransaction(tx.serialize());
    const result = await this.connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (result.value.err) {
      throw new RelayerError(502, `transaction ${signature} failed after simulation: ${JSON.stringify(result.value.err)}`);
    }
    return signature;
  }

  async joinSplit(body: any): Promise<string> {
    const send = await this.prepareJoinSplit(body);
    return send();
  }

  private async prepareJoinSplit(body: any, options: { queue?: boolean } = {}): Promise<SendOp> {
    const asset = idByte(body.assetId, "assetId");
    const { notes, ephemeralPubkey, iv, tag, ciphertext, encoded } = decodeProvedOp(body);
    const { root, nullifiers, commitments } = encoded;
    const owed = u64(body.owed, "owed");
    const fee = u64(body.fee, "fee");

    if (fee > owed) throw new RelayerError(400, "fee exceeds what the operation takes out of the pool");
    const minimum = this.minFee(asset);
    if (fee < minimum) throw new RelayerError(400, `fee ${fee} is below the relayer minimum ${minimum}`);

    const payload = {
      ephemeralPubkey: Buffer.from(ephemeralPubkey),
      iv: Buffer.from(iv),
      ciphertext: Buffer.from(ciphertext),
      tag: Buffer.from(tag),
    };
    const payoutCommitment = bytes(body.payoutCommitment, 32, "payoutCommitment");
    const ext = await joinSplitExtDataHash(
      asset,
      this.wallet.publicKey,
      fee,
      shieldedPayloadHash(payload),
      notes.map((note) => Buffer.from(note)),
      Buffer.from(payoutCommitment)
    );
    if (!(await this.joinSplitVerifier.verify(encoded, publicAmountField(0n, owed), ext))) {
      throw new RelayerError(400, "transaction rejected: InvalidJoinSplitProof");
    }
    await this.requireKnownAssetRoot(poolAssetTreePda(this.program.programId, asset), root);

    const buckets = nullifiers.map((n) => nullifierBucketPda(this.program.programId, n));
    const instruction = await this.program.methods
      .shieldedJoinSplit(
        asset,
        root,
        nullifiers,
        commitments,
        notes,
        new anchor.BN(owed.toString()),
        new anchor.BN(fee.toString()),
        encoded.proofA,
        encoded.proofB,
        encoded.proofC,
        ephemeralPubkey,
        iv,
        ciphertext,
        tag,
        payoutCommitment
      )
      .accounts({
        relayer: this.wallet.publicKey,
        federationConfig: this.pda(Buffer.from("sol_federation")),
        splPoolAsset: splPoolAssetPda(this.program.programId, asset),
        poolAssetTree: poolAssetTreePda(this.program.programId, asset),
        nullifierBucket0: buckets[0],
        nullifierBucket1: buckets[1],
        joinSplitOpRecord: joinSplitOpRecordPda(this.program.programId, nullifiers[0]),
        systemProgram: SystemProgram.programId,
        eventAuthority: eventAuthorityPda(this.program.programId),
        program: this.program.programId,
      } as any)
      .instruction();

    const send = async () => {
      try {
        return await this.submitV0([computeBudget(800_000), instruction], asset);
      } catch (err) {
        if (err instanceof SendTransactionError) throw rejection(err.logs, err.message);
        throw err;
      }
    };

    const guarded = () => this.spendOncePair(nullifiers, buckets, send);
    if (!this.submitter || options.queue === false) return guarded;
    const submitter = this.submitter;
    return () =>
      this.spendOncePair(nullifiers, buckets, async () => {
        try {
          return await submitter.submit(asset, send);
        } catch (err) {
          if (err instanceof SubmissionRefused) throw new RelayerError(err.status, err.message);
          throw err;
        }
      });
  }

  /// Carries an allocation into a liquidity vault, or a redemption out of one.
  async vaultOp(body: any): Promise<string> {
    const send = await this.prepareVaultOp(body);
    const submitter = this.vaultSubmitter;
    if (!submitter) return send();
    try {
      return await submitter.submit(idByte(body.vaultId, "vaultId"), send);
    } catch (err) {
      if (err instanceof SubmissionRefused) throw new RelayerError(err.status, err.message);
      throw err;
    }
  }

  /// Checks a vault operation and returns the function that sends it.
  private async prepareVaultOp(body: any): Promise<SendOp> {
    const vaultOps = this.vaultOps;
    if (!vaultOps) throw new RelayerError(503, "this relayer doesn't carry vault operations");
    const vaultId = idByte(body.vaultId, "vaultId");
    const inType = idByte(body.inType, "inType");
    const outType = idByte(body.outType, "outType");
    const { notes, ephemeralPubkey, iv, tag, ciphertext, encoded } = decodeProvedOp(body);
    const { root, nullifiers, commitments } = encoded;
    const amountDigest = bytes(body.amountDigest, 32, "amountDigest");

    const vaultKey = liquidityVaultPda(this.program.programId, vaultId);
    const vault: any = await this.program.account.liquidityVault.fetchNullable(vaultKey);
    if (!vault) throw new RelayerError(400, `no liquidity vault ${vaultId}`);
    if (vault.sealed) throw new RelayerError(409, "this vault's window is being netted; send it again shortly");

    const totals = vaultTotals(vault);
    let rate: bigint;
    if (inType === NOTE_TYPE_VALUE && outType === vaultId) {
      rate = vaultConversionRate(totals, "allocate");
    } else if (inType === vaultId && outType === NOTE_TYPE_VALUE) {
      if (totals.totalShares === 0n) throw new RelayerError(400, "this vault has no shares to redeem");
      rate = vaultConversionRate(totals, "redeem");
    } else {
      throw new RelayerError(400, "a vault operation converts value to this vault's shares or back, and nothing else");
    }

    const payload = {
      ephemeralPubkey: Buffer.from(ephemeralPubkey),
      iv: Buffer.from(iv),
      ciphertext: Buffer.from(ciphertext),
      tag: Buffer.from(tag),
    };
    const digest = BigInt("0x" + Buffer.from(amountDigest).toString("hex"));
    try {
      const intent = decodeVaultOpIntent(decryptComplianceEnvelope(vaultOps.intentKey, payload));
      await openVaultOp(vaultId, { inType, outType, rate, amountDigest: digest, intent });
    } catch (err) {
      throw new RelayerError(400, `the intent doesn't check out: ${err instanceof Error ? err.message : String(err)}`);
    }

    const signer = vaultOps.operator;
    const ext = await vaultOpExtDataHash(
      vaultId,
      signer.publicKey,
      shieldedPayloadHash(payload),
      notes.map((note) => Buffer.from(note))
    );
    if (!(await this.joinSplitVerifier.verify(encoded, 0n, ext, { inType: BigInt(inType), outType: BigInt(outType), rate, amountDigest: digest }))) {
      throw new RelayerError(400, "transaction rejected: InvalidJoinSplitProof");
    }
    await this.requireKnownAssetRoot(poolAssetTreePda(this.program.programId, vault.assetId), root);

    const buckets = nullifiers.map((n) => nullifierBucketPda(this.program.programId, n));
    const record = vaultOpRecordPda(this.program.programId, nullifiers[0]);
    const accounts = {
      relayer: signer.publicKey,
      federationConfig: this.pda(Buffer.from("sol_federation")),
      liquidityVault: vaultKey,
      splPoolAsset: splPoolAssetPda(this.program.programId, vault.assetId),
      poolAssetTree: poolAssetTreePda(this.program.programId, vault.assetId),
      nullifierBucket0: buckets[0],
      nullifierBucket1: buckets[1],
      vaultOpRecord: record,
      systemProgram: SystemProgram.programId,
      eventAuthority: eventAuthorityPda(this.program.programId),
      program: this.program.programId,
    };
    const instruction = await this.program.methods
      .shieldedVaultOp(
        vaultId,
        root,
        nullifiers,
        commitments,
        notes,
        inType,
        outType,
        amountDigest,
        encoded.proofA,
        encoded.proofB,
        encoded.proofC,
        ephemeralPubkey,
        iv,
        ciphertext,
        tag
      )
      .accounts(accounts as any)
      .instruction();

    const send = async () => {
      const waitFrom = Date.now();
      const now = await this.waitUnsealed(vaultKey);
      if (Date.now() - waitFrom > SLOW_SEND_MS) {
        this.log?.(`vault ${vaultId}: a send waited ${((Date.now() - waitFrom) / 1000).toFixed(1)}s for its window's seal to lift`);
      }
      const current = vaultConversionRate(now, inType === NOTE_TYPE_VALUE ? "allocate" : "redeem");
      if (current !== rate) {
        throw new RelayerError(409, "the vault's rate changed while this waited for its window; rebuild the proof at the new one");
      }
      try {
        return await this.submitVault([computeBudget(900_000), instruction], vaultId, vault.assetId, signer);
      } catch (err) {
        const logs = err instanceof SendTransactionError ? err.logs : null;
        const text = `${err instanceof Error ? err.message : String(err)} ${(logs ?? []).join(" ")}`;
        if (/InvalidJoinSplitProof|"Custom":6038/.test(text)) {
          throw new RelayerError(409, "the vault's rate changed as this was sent; rebuild the proof at the new one");
        }
        // Likewise a seal that landed first: the window closed under it.
        if (/VaultWindowSealed|"Custom":6047/.test(text)) {
          throw new RelayerError(409, "this vault's window was sealed as this was sent; send it again shortly");
        }
        if (/UnknownMerkleRoot|"Custom":6014/.test(text)) {
          throw new RelayerError(409, "the pool's tree moved on while this waited for its window; rebuild the proof against it as it is now");
        }
        if (err instanceof SendTransactionError) throw rejection(err.logs, err.message);
        throw err;
      }
    };
    return () => this.spendOncePair(nullifiers, buckets, send);
  }

  holdVault(vaultId: number, held: boolean): void {
    this.vaultSubmitter?.hold(vaultId, held);
  }

  /// Resolves once nothing of the vault's is mid-send.
  vaultWindowIdle(vaultId: number): Promise<void> {
    return this.vaultSubmitter?.idle(vaultId) ?? Promise.resolve();
  }

  async reservedVaultOp(body: any): Promise<string> {
    const send = await this.prepareVaultOp(body);
    const submitter = this.vaultSubmitter;
    return submitter ? submitter.reserve(idByte(body.vaultId, "vaultId"), send) : send();
  }

  private async vaultWindow(vaultId: number): Promise<LaneWindow | null> {
    const vault: any = await this.program.account.liquidityVault.fetchNullable(liquidityVaultPda(this.program.programId, vaultId));
    if (!vault) return null;
    return { window: vault.window, openedAtMs: vault.valuedAt.toNumber() * 1000, sealed: vault.sealed };
  }

  private async waitUnsealed(vaultKey: PublicKey, timeoutMs = 60_000): Promise<ReturnType<typeof vaultTotals>> {
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const vault: any = await this.program.account.liquidityVault.fetch(vaultKey);
      if (!vault.sealed) return vaultTotals(vault);
      if (this.now() > deadline) throw new RelayerError(503, "the vault's window has been sealed too long; try again shortly");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /// A vault's own lookup table: the accounts every operation on it names.
  private vaultLookupTable(vaultId: number, assetId: number, signer: Keypair): Promise<PublicKey> {
    return this.cached(`vault-lookup-table:${vaultId}`, async () => {
      const web3 = require("@solana/web3.js") as typeof import("@solana/web3.js");
      const [createIx, table] = web3.AddressLookupTableProgram.createLookupTable({
        authority: signer.publicKey,
        payer: signer.publicKey,
        recentSlot: await this.connection.getSlot("finalized"),
      });
      const extendIx = web3.AddressLookupTableProgram.extendLookupTable({
        payer: signer.publicKey,
        authority: signer.publicKey,
        lookupTable: table,
        addresses: [
          this.pda(Buffer.from("sol_federation")),
          liquidityVaultPda(this.program.programId, vaultId),
          splPoolAssetPda(this.program.programId, assetId),
          poolAssetTreePda(this.program.programId, assetId),
          SystemProgram.programId,
          ComputeBudgetProgram.programId,
          eventAuthorityPda(this.program.programId),
        ],
      });
      const tx = new web3.Transaction().add(createIx, extendIx);
      await web3.sendAndConfirmTransaction(this.connection, tx, [signer], { commitment: "confirmed" });
      const extendedAt = await this.connection.getSlot();
      while ((await this.connection.getSlot()) <= extendedAt) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return table;
    });
  }

  private reportSlowSend(what: string, marks: [string, number][], signature: string): void {
    const took = marks[marks.length - 1][1] - marks[0][1];
    if (took <= SLOW_SEND_MS) return;
    const phases = marks.slice(1).map(([phase, at], i) => `${phase} ${((at - marks[i][1]) / 1000).toFixed(1)}s`);
    const sentAt = marks.find(([phase]) => phase === "send")?.[1];
    this.log?.(
      `${what}: slow send, ${(took / 1000).toFixed(1)}s (${phases.join(", ")}) — ${signature}` +
        (sentAt ? ` sent ${new Date(sentAt).toISOString()}` : "")
    );
  }

  private async submitVault(instructions: TransactionInstruction[], vaultId: number, assetId: number, signer: Keypair): Promise<string> {
    const web3 = require("@solana/web3.js") as typeof import("@solana/web3.js");
    const marks: [string, number][] = [["start", Date.now()]];
    const mark = (phase: string) => marks.push([phase, Date.now()]);
    const table = (await this.connection.getAddressLookupTable(await this.vaultLookupTable(vaultId, assetId, signer))).value;
    if (!table) throw new RelayerError(500, "the vault's lookup table is missing");
    mark("lookup table");
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash("confirmed");
    mark("blockhash");
    const message = new web3.TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions }).compileToV0Message([table]);
    const tx = new web3.VersionedTransaction(message);
    tx.sign([signer]);
    const simulation = await this.connection.simulateTransaction(tx, { commitment: "confirmed" });
    mark("simulate");
    if (simulation.value.err) throw rejection(simulation.value.logs, JSON.stringify(simulation.value.err));
    const signature = await this.connection.sendTransaction(tx);
    mark("send");
    const result = await this.connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    mark("confirm");
    this.reportSlowSend(`vault ${vaultId}`, marks, signature);
    if (result.value.err) {
      throw new RelayerError(502, `transaction ${signature} failed after simulation: ${JSON.stringify(result.value.err)}`);
    }
    return signature;
  }

  /// `spendOnce` over both of a join-split's input nullifiers.
  private async spendOncePair(
    nullifiers: number[][],
    buckets: PublicKey[],
    submit: () => Promise<string>
  ): Promise<string> {
    const keys = nullifiers.map((n) => Buffer.from(n).toString("hex"));
    for (const key of keys) {
      if (this.spent.has(key)) throw new RelayerError(409, "this note has already been spent");
      if (this.inFlight.has(key)) throw new RelayerError(409, "this note is already being spent");
    }
    for (const key of keys) this.inFlight.add(key);
    try {
      for (let i = 0; i < buckets.length; i++) {
        const bucket = await this.connection.getAccountInfo(buckets[i]);
        if (bucket && bucketHolds(bucket.data, nullifiers[i])) {
          for (const key of keys) this.rememberSpent(key);
          throw new RelayerError(409, "this note has already been spent");
        }
      }
      const signature = await submit();
      for (const key of keys) this.rememberSpent(key);
      return signature;
    } finally {
      for (const key of keys) this.inFlight.delete(key);
    }
  }

  /// Requires `root` to be one of the asset tree's recent on-chain roots.
  private async requireKnownAssetRoot(tree: PublicKey, root: number[]): Promise<void> {
    const key = tree.toBase58();
    const rootHex = Buffer.from(root).toString("hex");
    const entry = this.roots.get(key);
    if (entry?.roots.has(rootHex)) return;
    if (entry && this.now() - entry.at < this.rootRefreshMs) throw new RelayerError(400, UNKNOWN_ROOT);

    let refresh = this.rootRefreshes.get(key);
    if (!refresh) {
      refresh = this.program.account.poolAssetTree
        .fetchNullable(tree)
        .then((account: any) => {
          const roots = new Set<string>();
          for (const known of account?.roots ?? []) {
            const hex = Buffer.from(known).toString("hex");
            if (/[^0]/.test(hex)) roots.add(hex);
          }
          this.roots.set(key, { at: this.now(), roots });
          return roots;
        })
        .finally(() => this.rootRefreshes.delete(key));
      this.rootRefreshes.set(key, refresh);
    }
    if (!(await refresh).has(rootHex)) throw new RelayerError(400, UNKNOWN_ROOT);
  }

  /// The lookup table every join-split of an asset shares.
  private assetLookupTable(assetId: number): Promise<PublicKey> {
    return this.cached(`asset-lookup-table:${assetId}`, async () => {
      const web3 = require("@solana/web3.js") as typeof import("@solana/web3.js");
      const [createIx, table] = web3.AddressLookupTableProgram.createLookupTable({
        authority: this.wallet.publicKey,
        payer: this.wallet.publicKey,
        recentSlot: await this.connection.getSlot("finalized"),
      });
      const extendIx = web3.AddressLookupTableProgram.extendLookupTable({
        payer: this.wallet.publicKey,
        authority: this.wallet.publicKey,
        lookupTable: table,
        addresses: [
          this.pda(Buffer.from("sol_federation")),
          splPoolAssetPda(this.program.programId, assetId),
          poolAssetTreePda(this.program.programId, assetId),
          SystemProgram.programId,
          eventAuthorityPda(this.program.programId),
        ],
      });
      await this.submit([createIx, extendIx]);
      const extendedAt = await this.connection.getSlot();
      while ((await this.connection.getSlot()) <= extendedAt) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return table;
    });
  }

  /// Sends as a v0 transaction against the shared lookup table.
  private async submitV0(instructions: TransactionInstruction[], assetId: number): Promise<string> {
    const web3 = require("@solana/web3.js") as typeof import("@solana/web3.js");
    const marks: [string, number][] = [["start", Date.now()]];
    const mark = (phase: string) => marks.push([phase, Date.now()]);
    const lookup = await this.assetLookupTable(assetId);
    const table = (await this.connection.getAddressLookupTable(lookup)).value;
    if (!table) throw new RelayerError(500, "the operation lookup table is missing");
    mark("lookup table");
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash("confirmed");
    mark("blockhash");
    const message = new web3.TransactionMessage({
      payerKey: this.wallet.publicKey,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message([table]);
    const tx = new web3.VersionedTransaction(message);
    tx.sign([this.wallet]);

    const simulation = await this.connection.simulateTransaction(tx, { commitment: "confirmed" });
    mark("simulate");
    if (simulation.value.err) throw rejection(simulation.value.logs, JSON.stringify(simulation.value.err));
    const signature = await this.connection.sendTransaction(tx);
    mark("send");
    const result = await this.connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    mark("confirm");
    this.reportSlowSend(`asset ${assetId}`, marks, signature);
    if (result.value.err) {
      throw new RelayerError(502, `transaction ${signature} failed after simulation: ${JSON.stringify(result.value.err)}`);
    }
    return signature;
  }
}

/// A send slower than this logs where its time went.
const SLOW_SEND_MS = 5_000;

/// The three numbers a vault's rates come from, off its decoded account.
function vaultTotals(vault: any): { totalShares: bigint; deployed: bigint; withdrawFeeBps: bigint } {
  return {
    totalShares: BigInt(vault.totalShares.toString()),
    deployed: BigInt(vault.deployed.toString()),
    withdrawFeeBps: BigInt(vault.withdrawFeeBps ?? 0),
  };
}
