// Allocating into a liquidity vault and redeeming out of one, from the page.

import { PublicKey } from "@solana/web3.js";
import { LiquidityVaultView, vaultRate } from "../api/chain";
import { RelayerClient, RelayerError } from "../api/relayer";
import { JOIN_SPLIT_CIRCUIT } from "../config";
import { poolWorker } from "./prover";
import type { OwnedAssetNote } from "./work";
import { convertAt, planConversion, type Returning } from "./vault_plan";

export { convertAt, planConversion, settledHoldings, type ConversionStep, type Returning } from "./vault_plan";

export type VaultDirection = "allocate" | "redeem";

export interface VaultOperation {
  leaves: string[];
  notesHex: string[];
  /// One or two leaf indices: value notes to allocate, or share notes to redeem.
  spend: number[];
  vault: LiquidityVaultView;
  direction: VaultDirection;
  /// Put this much of the result in the first output and the rest in the second, in the output's units.
  split?: bigint;
  /// The operator — the only key the program takes vault operations from.
  operator: PublicKey;
  compliancePublicKey: Uint8Array;
}

async function proveVaultOperation(operation: VaultOperation) {
  return poolWorker.vaultOpProve({
    leaves: operation.leaves,
    notes: operation.notesHex,
    spend: operation.spend,
    vaultId: operation.vault.vaultId,
    direction: operation.direction,
    rate: vaultRate(operation.vault, operation.direction).toString(),
    ...(operation.split === undefined ? {} : { split: operation.split.toString() }),
    signer: operation.operator.toBase58(),
    compliancePublicKey: operation.compliancePublicKey,
    circuit: JOIN_SPLIT_CIRCUIT,
  });
}

export function shareValue(vault: Pick<LiquidityVaultView, "totalShares" | "deployed">, shares: bigint): bigint {
  if (vault.totalShares === 0n) return 0n;
  return (shares * vault.deployed) / vault.totalShares;
}


export interface ConversionContext {
  relayer: RelayerClient;
  operator: PublicKey;
  compliancePublicKey: Uint8Array;
  vaultId: number;
  /// Rescans: the tree, this wallet's notes, and the vault as it is now.
  refresh: () => Promise<{ leaves: string[]; notesHex: string[]; notes: OwnedAssetNote[]; vault: LiquidityVaultView }>;
  onStatus?: (status: string) => void;
  onReturning?: (rest: Returning | null) => void;
}

export async function convertAmount(
  context: ConversionContext,
  direction: VaultDirection,
  target: bigint
): Promise<{ converted: bigint; produced: bigint; operations: number; signatures: string[] }> {
  const inType = (vaultId: number) => (direction === "allocate" ? 0 : vaultId);
  let state = await context.refresh();
  const mine = (notes: OwnedAssetNote[], type: number) =>
    notes
      .filter((note) => !note.spent && note.type === type)
      .map((note) => ({ leafIndex: note.leafIndex, amount: BigInt(note.amount) }));
  const plan = planConversion(mine(state.notes, inType(context.vaultId)), target);
  if (!plan) throw new Error(direction === "allocate" ? "your shielded balance doesn't cover that" : "you don't hold that many shares");

  const back: VaultDirection = direction === "allocate" ? "redeem" : "allocate";
  const total = plan.length + plan.filter((step) => step.take !== undefined).length;
  let done = 0;
  let converted = 0n;
  let produced = 0n;
  /// What the relayer answered for each operation; one found on chain after a lost answer has none.
  const signatures: string[] = [];
  const say = (what: string) => context.onStatus?.(total > 1 ? `Step ${done + 1} of ${total}: ${what}` : what);

  for (const step of plan) {
    const result = await withFreshRate(context, state, direction, (vault) => {
      const rate = vaultRate(vault, direction);
      return {
        spend: step.spend,
        ...(step.take === undefined ? {} : { split: convertAt(step.take, rate) }),
      };
    }, say);
    if (result.signature) signatures.push(result.signature);
    done++;
    if (step.take === undefined) {
      converted += result.sumIn;
      produced += result.sumOut;
      state = await context.refresh();
      continue;
    }
    const kept = result.split!;
    const rest = result.sumOut - kept;
    converted += step.take;
    produced += kept;
    if (rest === 0n) {
      state = await context.refresh();
      continue;
    }
    const outType = direction === "allocate" ? context.vaultId : 0;
    const newerThan = state.notes.reduce((max, note) => Math.max(max, note.leafIndex), -1);
    context.onReturning?.({ vaultId: context.vaultId, direction, type: outType, amount: rest, newerThan });
    try {
      // The rest is a new note of the output type.
      say("finding the remainder so it can go back");
      const known = new Set(state.notes.map((note) => note.leafIndex));
      let restNote: OwnedAssetNote | undefined;
      for (let attempt = 0; attempt < 20 && !restNote; attempt++) {
        if (attempt > 0) await pause(2_000);
        state = await context.refresh();
        restNote = state.notes.find(
          (note) => !note.spent && !known.has(note.leafIndex) && note.type === outType && BigInt(note.amount) === rest
        );
      }
      if (!restNote) {
        throw new Error(
          "the first half went through, but the remainder hasn't shown up to send back yet — rescan in a moment; " +
            "it is yours either way"
        );
      }
      const spend = [restNote.leafIndex];
      const returned = await withFreshRate(context, state, back, () => ({ spend }), (what) =>
        say(direction === "allocate" ? `returning the rest to your balance — ${what}` : `keeping the rest in the pool — ${what}`)
      );
      if (returned.signature) signatures.push(returned.signature);
      done++;
      state = await context.refresh();
    } finally {
      context.onReturning?.(null);
    }
  }
  return { converted, produced, operations: done, signatures };
}

async function withFreshRate(
  context: ConversionContext,
  initial: Awaited<ReturnType<ConversionContext["refresh"]>>,
  direction: VaultDirection,
  shape: (vault: LiquidityVaultView) => { spend: number[]; split?: bigint },
  say: (what: string) => void
): Promise<{ sumIn: bigint; sumOut: bigint; split?: bigint; signature?: string }> {
  let state = initial;
  for (let attempt = 0; ; attempt++) {
    if (state.vault.sealed) {
      if (attempt >= 40) throw new Error("the pool's window has been settling for over two minutes; try again shortly");
      say("the pool is settling its window; waiting for the next one");
      await pause(3_000);
      state = await context.refresh();
      continue;
    }
    if (direction === "redeem" && state.vault.totalShares === 0n) {
      if (attempt >= 40) throw new Error("the pool hasn't counted its first shares yet; try again shortly");
      say("the pool is new — waiting for its first window to count the shares");
      await pause(3_000);
      state = await context.refresh();
      continue;
    }
    const { spend, split } = shape(state.vault);
    say("proving on your device");
    const proved = await proveVaultOperation({
      leaves: state.leaves,
      notesHex: state.notesHex,
      spend,
      vault: state.vault,
      direction,
      ...(split === undefined ? {} : { split }),
      operator: context.operator,
      compliancePublicKey: context.compliancePublicKey,
    });
    const result = { sumIn: BigInt(proved.sumIn), sumOut: BigInt(proved.sumOut), ...(split === undefined ? {} : { split }) };
    say("with the relayer, waiting for the pool's window among decoys");
    try {
      const { signature } = await context.relayer.vaultOp(proved.request);
      return { ...result, signature };
    } catch (err) {
      const moved = err instanceof RelayerError && err.status === 409;
      if (!moved) {
        // Refused outright: nothing was sent.
        if (err instanceof RelayerError && err.status >= 400 && err.status < 500) throw err;
        if (await landed(context, spend, say)) return result;
        throw err;
      }
      if (attempt >= 44) throw err;
      say("the pool moved on while this waited for its window; proving again after its next window");
      state = await context.refresh();
      const seen = state.vault.window;
      for (let wait = 0; wait < 45 && state.vault.window === seen; wait++) {
        await pause(2_000);
        state = await context.refresh();
      }
    }
  }
}

/// Whether an operation spending `spend` reached the chain after all: its inputs show as spent.
async function landed(context: ConversionContext, spend: number[], say: (what: string) => void): Promise<boolean> {
  say("the answer didn't come back; checking the chain for the operation");
  for (let attempt = 0; attempt < 40; attempt++) {
    const state = await context.refresh().catch(() => null);
    const spent = state && spend.every((leaf) => state.notes.find((note) => note.leafIndex === leaf)?.spent);
    if (spent) return true;
    await pause(5_000);
  }
  return false;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
