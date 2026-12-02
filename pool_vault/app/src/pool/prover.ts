// The page's handle on the worker (pool/pool.worker.ts).

// Types only.
import type {
  AssetScanResult,
  Job,
  JobResult,
  JoinSplitProveJob,
  JoinSplitProveResult,
  NoteAddressResult,
  OwnedAssetNote,
  OpenResult,
  SignStealthResult,
  StealthResult,
  VaultOpProveJob,
  VaultOpProveResult,
} from "./work";
import type { StealthPurpose } from "@repo/scripts/stealth";

type Pending = { resolve: (result: JobResult) => void; reject: (err: Error) => void };

export class PoolWorker {
  private worker: Worker | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  /// True when the work really is off the main thread.
  get offThread(): boolean {
    return typeof Worker !== "undefined";
  }

  private start(): Worker {
    if (!this.worker) {
      const worker = new Worker(new URL("./pool.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<{ id: number; result?: JobResult; error?: string }>) => {
        const { id, result, error } = event.data;
        const waiting = this.pending.get(id);
        if (!waiting) return;
        this.pending.delete(id);
        if (error !== undefined) waiting.reject(new Error(error));
        else waiting.resolve(result!);
      };
      worker.onerror = (event) => this.failAll(new Error(`the prover stopped: ${event.message || "unknown error"}`));
      this.worker = worker;
    }
    return this.worker;
  }

  private failAll(err: Error): void {
    for (const waiting of this.pending.values()) waiting.reject(err);
    this.pending.clear();
    this.worker = null;
  }

  private async run(job: Job): Promise<JobResult> {
    if (!this.offThread) {
      // No `Worker` (Node, and a very old browser): same code, same thread.
      const { fetchProvingArtifacts, perform } = await import("./work");
      return perform(job, fetchProvingArtifacts);
    }
    const id = this.nextId++;
    const worker = this.start();
    return new Promise<JobResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, job });
    });
  }

  /// The exact bytes the wallet must sign.
  async seedMessage(): Promise<Uint8Array> {
    const result = (await this.run({ kind: "seed-message" })) as { kind: "seed-message"; message: Uint8Array };
    return result.message;
  }

  /// Derives this session's note seed from the wallet's signature and keeps it in the worker.
  async open(signature: Uint8Array): Promise<OpenResult["metaAddress"]> {
    const result = (await this.run({ kind: "open", signature })) as OpenResult;
    return result.metaAddress;
  }

  /// Drops the session's seed from the worker. Safe to call with none.
  async close(): Promise<void> {
    await this.run({ kind: "close" });
  }

  /// Where a withdrawal from each of these leaves would land.
  async stealthWallets(indices: number[], purpose?: StealthPurpose): Promise<StealthResult["wallets"]> {
    const result = (await this.run({ kind: "stealth", indices, purpose })) as StealthResult;
    return result.wallets;
  }

  /// Signs a transaction message as the stealth wallet of leaf `index`.
  async signStealth(
    index: number,
    message: Uint8Array,
    purpose?: StealthPurpose
  ): Promise<{ signature: Uint8Array; destination: string }> {
    const result = (await this.run({ kind: "sign-stealth", index, message, purpose })) as SignStealthResult;
    return { signature: result.signature, destination: result.destination };
  }

  /// Where someone else sends this wallet a note.
  async noteAddress(): Promise<NoteAddressResult["address"]> {
    const result = (await this.run({ kind: "note-address" })) as NoteAddressResult;
    return result.address;
  }

  /// This wallet's notes among an asset's leaves, with their amounts and which are spent.
  async assetScan(
    leaves: string[],
    notes: string[],
    nullifiers: string[],
    programId: string,
    /// Vaults whose share notes to look for too.
    vaultIds: number[] = []
  ): Promise<OwnedAssetNote[]> {
    const result = (await this.run({ kind: "asset-scan", leaves, notes, nullifiers, programId, vaultIds })) as AssetScanResult;
    return result.notes;
  }

  /// A vault operation's proof and whole request.
  async vaultOpProve(job: Omit<VaultOpProveJob, "kind">): Promise<VaultOpProveResult> {
    return (await this.run({ ...job, kind: "vault-op-prove" })) as VaultOpProveResult;
  }

  /// A join-split proof: two notes in, two out.
  async joinSplitProve(job: Omit<JoinSplitProveJob, "kind">): Promise<JoinSplitProveResult> {
    return (await this.run({ ...job, kind: "join-split-prove" })) as JoinSplitProveResult;
  }

  warm(circuit: { wasmUrl: string; zkeyUrl: string }): void {
    void this.run({ kind: "warm", circuit }).catch(() => undefined);
  }
}

/// One worker for the page. Created lazily on the first job.
export const poolWorker = new PoolWorker();
