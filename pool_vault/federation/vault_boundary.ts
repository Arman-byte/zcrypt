import type { VaultTotals, WindowCover } from "./vault_cover";
import type { OpenVaultOp, VaultView } from "./vault_windows";
import { netWindow } from "./vault_netting";

export interface BoundaryRelayer {
  holdVault(vaultId: number, held: boolean): void;
  vaultWindowIdle(vaultId: number): Promise<void>;
  reservedVaultOp(body: unknown): Promise<string>;
}

/// One of the relayer's conversions, ready to send: `spent` is the float's leaves it spends.
export interface BuiltConversion {
  body: unknown;
  effect: bigint;
  spent?: number[];
}

/// How many times a conversion is proved again when the tree moved on under it.
const REBUILD_ATTEMPTS = 3;

function treeMovedOn(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /UnknownMerkleRoot|tree moved on|"Custom":6014/.test(text);
}

export interface BoundaryChain {
  liquidityVaults(): Promise<VaultView[]>;
  openVaultOps(vaultId: number): Promise<OpenVaultOp[]>;
  sealVaultWindow(vaultId: number): Promise<string>;
  /// The numbers the window's operations were proved against.
  vaultTotals(vaultId: number): Promise<VaultTotals>;
}

export interface BoundaryCover {
  handles(vaultId: number): boolean;
  planWindow(vaultId: number, usersNet: bigint, totals: VaultTotals): Promise<WindowCover>;
  buildFirst(vaultId: number, planned: WindowCover): Promise<BuiltConversion>;
  /// `retryOf`: an attempt that never landed, to prove again with the same note.
  buildSecond(vaultId: number, planned: WindowCover, retryOf?: BuiltConversion): Promise<BuiltConversion>;
  settle(vaultId: number, relayerNet: bigint, bootstrapDone: bigint): void;
}

export interface VaultBoundaryDeps {
  relayer: BoundaryRelayer;
  chain: BoundaryChain;
  cover: BoundaryCover;
  windowMs: number;
  now: () => number;
  log?: (message: string) => void;
  state?: ClosingState;
}

/// Which vaults are mid-close, and each asset's queue of closes.
export interface ClosingState {
  closing: Set<number>;
  assetQueues: Map<number, Promise<void>>;
}

export function closingState(): ClosingState {
  return { closing: new Set(), assetQueues: new Map() };
}

/// Closes every rounded vault whose window is due.
export async function closeDueWindows(deps: VaultBoundaryDeps): Promise<void> {
  const state = deps.state ?? closingState();
  const started: Promise<void>[] = [];
  for (const vault of await deps.chain.liquidityVaults()) {
    if (!deps.cover.handles(vault.vaultId)) continue;
    // `closeWindow` owns the hold while it runs.
    if (state.closing.has(vault.vaultId)) continue;
    const fresh = vault.totalShares === 0n;
    deps.relayer.holdVault(vault.vaultId, fresh);
    if (vault.sealed) continue;
    if (deps.now() - vault.valuedAtMs < deps.windowMs) continue;
    if (fresh) deps.log?.(`vault ${vault.vaultId} has no shares yet — its users wait for this first window to give the relayer's float shares`);

    state.closing.add(vault.vaultId);
    const queued = (state.assetQueues.get(vault.assetId) ?? Promise.resolve())
      .then(() => closeWindow(deps, vault.vaultId, { keepHeld: fresh }))
      .catch((err) => {
        deps.log?.(`vault ${vault.vaultId}: closing the window failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => state.closing.delete(vault.vaultId));
    state.assetQueues.set(vault.assetId, queued);
    started.push(queued);
  }
  await Promise.all(started);
}

export async function closeWindow(deps: VaultBoundaryDeps, vaultId: number, options: { keepHeld?: boolean } = {}): Promise<void> {
  const { relayer, chain, cover, log } = deps;
  relayer.holdVault(vaultId, true);
  try {
    await relayer.vaultWindowIdle(vaultId);
    const ops = await chain.openVaultOps(vaultId);
    if (ops.some((op) => !op.op)) {
      log?.(`vault ${vaultId}: an operation in this window can't be opened — sealing without rounding`);
      return;
    }
    const totals = await chain.vaultTotals(vaultId);
    const usersNet = (await netWindow(vaultId, totals, ops.map((op) => op.op!))).netValue;
    const planned = await cover.planWindow(vaultId, usersNet, totals);
    if (!planned.plan) {
      if (planned.cover !== 0n) {
        log?.(`WARNING vault ${vaultId}: the rounding float can't cover ${planned.cover} — this window's net is published exact`);
      }
      cover.settle(vaultId, 0n, 0n);
      return;
    }

    const sendRebuilding = async (build: (retryOf?: BuiltConversion) => Promise<BuiltConversion>): Promise<BuiltConversion> => {
      let built = await build();
      for (let attempt = 1; ; attempt++) {
        try {
          await relayer.reservedVaultOp(built.body);
          return built;
        } catch (err) {
          if (attempt >= REBUILD_ATTEMPTS || !treeMovedOn(err)) throw err;
          log?.(`vault ${vaultId}: the tree moved on under the rounding conversion — proving it again (attempt ${attempt + 1})`);
          built = await build(built);
        }
      }
    };

    let relayerNet = 0n;
    let firstLanded = false;
    try {
      const first = await sendRebuilding(() => cover.buildFirst(vaultId, planned));
      relayerNet += first.effect;
      firstLanded = true;
      if (planned.plan.second) {
        const second = await sendRebuilding((retryOf) => cover.buildSecond(vaultId, planned, retryOf));
        relayerNet += second.effect;
      }
    } catch (err) {
      log?.(
        `WARNING vault ${vaultId}: rounding this window failed part-way (${err instanceof Error ? err.message : String(err)}) — ` +
          "its net is off the grid by what did land"
      );
    }
    cover.settle(vaultId, relayerNet, firstLanded ? planned.bootstrap : 0n);
  } finally {
    try {
      await relayer.vaultWindowIdle(vaultId);
      await chain.sealVaultWindow(vaultId);
    } finally {
      relayer.holdVault(vaultId, options.keepHeld ?? false);
    }
  }
}
