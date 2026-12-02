import { createHash, randomInt } from "crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import * as anchor from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";

import type { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { AssetLeafSource, JoinSplitProvingArtifacts, NOTE_TYPE_VALUE, NoteViewingKey, deriveNoteAddress } from "../scripts/join_split";
import { noteSeedFromKeypair } from "../scripts/note_derivation";
import { VaultOpRequestBody, buildVaultOpRequest } from "../scripts/vault_op_request";
import { vaultConversionRate } from "../scripts/vault_op";
import { CoverPlan, carryAfter, coverForWindow, planCover } from "./net_rounding";
import { OwnAssetNotes, OwnedLeaf, shieldToSelf } from "./own_notes";

/// Domain separator for the rounding float's key.
const ROUNDING_SEED_DST = "zpool-vault-rounding-seed-v1";
const SPENDING_TIMEOUT_MS = 5 * 60_000;

export interface RoundedVault {
  vaultId: number;
  assetId: number;
  /// The step every published net is a multiple of, in the asset's base units.
  step: bigint;
}

/// The vault's numbers every conversion in the window is proved against.
export interface VaultTotals {
  totalShares: bigint;
  deployed: bigint;
  withdrawFeeBps: bigint;
}

export interface WindowCover {
  target: bigint;
  cover: bigint;
  bootstrap: bigint;
  plan: CoverPlan | null;
  totals: VaultTotals;
}

export class VaultCover {
  private readonly vaults = new Map<number, RoundedVault>();
  private readonly carry = new Map<number, bigint>();
  /// `assetId:leafIndex` → when a conversion took it.
  private readonly spending = new Map<string, number>();
  private readonly notes: OwnAssetNotes;
  private readonly viewing: Promise<NoteViewingKey>;

  constructor(
    private readonly options: {
      program: anchor.Program<SolZcashBridge>;
      /// The relayer's key: the float's seed, and the payer of its top-ups.
      wallet: Keypair;
      /// The operator, whom every vault operation's proof names as signer.
      operator: PublicKey;
      /// The federation's raw X25519 key, which every intent is encrypted to.
      compliancePublicKey: Uint8Array;
      leaves: AssetLeafSource;
      vaults: RoundedVault[];
      random?: (maxExclusive: number) => number;
      now?: () => number;
      artifacts?: JoinSplitProvingArtifacts;
      log?: (message: string) => void;
      /// Where each vault's carry is kept across restarts.
      carryFile?: string;
    }
  ) {
    for (const vault of options.vaults) {
      if (vault.step <= 0n) throw new Error(`vault ${vault.vaultId}: the rounding step must be positive`);
      this.vaults.set(vault.vaultId, vault);
    }
    if (options.carryFile && existsSync(options.carryFile)) {
      const saved = JSON.parse(readFileSync(options.carryFile, "utf8")) as Record<string, string>;
      for (const [vaultId, carry] of Object.entries(saved)) this.carry.set(Number(vaultId), BigInt(carry));
    }
    const seed = createHash("sha512")
      .update(Buffer.concat([Buffer.from(ROUNDING_SEED_DST), noteSeedFromKeypair(options.wallet)]))
      .digest();
    this.viewing = deriveNoteAddress(seed);
    this.notes = new OwnAssetNotes({
      programId: options.program.programId,
      leaves: options.leaves,
      viewing: this.viewing,
      types: [NOTE_TYPE_VALUE, ...options.vaults.map((v) => BigInt(v.vaultId))],
    });
  }

  handles(vaultId: number): boolean {
    return this.vaults.has(vaultId);
  }

  carried(vaultId: number): bigint {
    return this.carry.get(vaultId) ?? 0n;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  async planWindow(vaultId: number, usersNet: bigint, totals: VaultTotals): Promise<WindowCover> {
    const vault = this.requireVault(vaultId);
    const { values, shares } = await this.float(vault);
    const allocateRate = vaultConversionRate(totals, "allocate");
    const redeemRate = vaultConversionRate(totals, "redeem");
    const shareValue = (amount: bigint) =>
      totals.totalShares === 0n ? 0n : (amount * totals.deployed) / totals.totalShares;
    const valueHeld = values.reduce((sum, leaf) => sum + leaf.note.amount, 0n);
    const sharesHeld = shareValue(shares.reduce((sum, leaf) => sum + leaf.note.amount, 0n));

    let bootstrap = 0n;
    if (sharesHeld < vault.step && valueHeld >= 4n * vault.step) bootstrap = 2n * vault.step;
    else if (valueHeld < 2n * vault.step && sharesHeld >= 3n * vault.step) bootstrap = -2n * vault.step;

    const random = this.options.random ?? randomInt;
    const carry = this.carried(vaultId);
    const noteList = (leaves: OwnedLeaf[]) => leaves.map((leaf) => ({ leafIndex: leaf.leafIndex, amount: leaf.note.amount }));
    const attempt = (withBootstrap: bigint) => {
      const { target, cover } = coverForWindow({ usersNet, carry, step: vault.step, bootstrap: withBootstrap, random });
      const plan = planCover({
        cover,
        valueNotes: noteList(values),
        shareNotes: noteList(shares),
        allocateRate,
        redeemRate,
        step: vault.step,
      });
      const extra = plan?.extra ?? 0n;
      return { target: target + extra, cover, bootstrap: withBootstrap + extra, plan, totals };
    };
    const first = attempt(bootstrap);
    // A rebalance the float can't pay for this window waits for one it can.
    return first.plan || first.cover === 0n || bootstrap === 0n ? first : attempt(0n);
  }

  /// The first conversion of a planned cover.
  async buildFirst(vaultId: number, planned: WindowCover): Promise<{ body: VaultOpRequestBody; effect: bigint; spent: number[] }> {
    const vault = this.requireVault(vaultId);
    const step = planned.plan!.first;
    const state = await this.notes.sync(vault.assetId);
    const inputs = step.spend.map((leafIndex) => {
      const leaf = state.owned.find((owned) => owned.leafIndex === leafIndex);
      if (!leaf) throw new Error(`the float has no note at leaf ${leafIndex}`);
      return { note: leaf.note, leafIndex };
    });
    for (const leafIndex of step.spend) this.spending.set(`${vault.assetId}:${leafIndex}`, this.now());
    return { ...(await this.build(vault, step.direction, inputs, planned.totals, step.split, state.tree)), spent: step.spend };
  }

  async buildSecond(
    vaultId: number,
    planned: WindowCover,
    retryOf?: { spent?: number[] },
    timeoutMs = 30_000
  ): Promise<{ body: VaultOpRequestBody; effect: bigint; spent: number[] }> {
    const vault = this.requireVault(vaultId);
    const step = planned.plan!.second!;
    const type = step.direction === "redeem" ? BigInt(vaultId) : NOTE_TYPE_VALUE;
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const state = await this.notes.sync(vault.assetId);
      const rest = this.notes
        .unspent(state, type)
        .find((leaf) =>
          retryOf?.spent
            ? retryOf.spent.includes(leaf.leafIndex)
            : leaf.note.amount === step.amount && !this.isSpending(vault.assetId, leaf.leafIndex)
        );
      if (rest) {
        this.spending.set(`${vault.assetId}:${rest.leafIndex}`, this.now());
        const built = await this.build(vault, step.direction, [{ note: rest.note, leafIndex: rest.leafIndex }], planned.totals, undefined, state.tree);
        return { ...built, spent: [rest.leafIndex] };
      }
      if (this.now() > deadline) throw new Error(`vault ${vaultId}: the first conversion's rest never showed up in the tree`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /// Records what the relayer actually moved this window.
  settle(vaultId: number, relayerNet: bigint, bootstrapDone: bigint): void {
    this.carry.set(vaultId, carryAfter({ carry: this.carried(vaultId), relayerNet, bootstrap: bootstrapDone }));
    const file = this.options.carryFile;
    if (file) {
      // Written whole and renamed into place, so a crash mid-write can't leave a file that fails to load.
      const saved = Object.fromEntries([...this.carry].map(([id, carry]) => [String(id), carry.toString()]));
      writeFileSync(`${file}.tmp`, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
  }

  async maintain(assetId: number, target: { minValue: bigint; noteValue: bigint }): Promise<number> {
    let added = 0;
    let state = await this.notes.sync(assetId);
    for (;;) {
      const held = this.notes.unspent(state).reduce((sum, leaf) => sum + leaf.note.amount, 0n);
      if (held >= target.minValue) break;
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
        this.options.log?.(`asset ${assetId}: could not top up the rounding float: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
      added++;
      const caught = await this.notes.syncPast(assetId, ownedBefore);
      if (!caught) {
        this.options.log?.(`asset ${assetId}: the indexer doesn't show the new rounding-float note yet — the next upkeep carries on`);
        break;
      }
      state = caught;
    }
    if (added > 0) this.options.log?.(`asset ${assetId}: added ${added} note(s) to the rounding float`);
    return added;
  }

  /// The float's value and share holdings for a vault, as the chain shows them.
  async floatStatus(vaultId: number): Promise<{ value: bigint; shares: bigint }> {
    const { values, shares } = await this.float(this.requireVault(vaultId));
    return {
      value: values.reduce((sum, leaf) => sum + leaf.note.amount, 0n),
      shares: shares.reduce((sum, leaf) => sum + leaf.note.amount, 0n),
    };
  }

  private async float(vault: RoundedVault): Promise<{ values: OwnedLeaf[]; shares: OwnedLeaf[] }> {
    const state = await this.notes.sync(vault.assetId);
    const free = (leaf: OwnedLeaf) => leaf.note.amount > 0n && !this.isSpending(vault.assetId, leaf.leafIndex);
    return {
      values: this.notes.unspent(state, NOTE_TYPE_VALUE).filter(free),
      shares: this.notes.unspent(state, BigInt(vault.vaultId)).filter(free),
    };
  }

  private isSpending(assetId: number, leafIndex: number): boolean {
    const key = `${assetId}:${leafIndex}`;
    const at = this.spending.get(key);
    if (at === undefined) return false;
    if (this.now() - at > SPENDING_TIMEOUT_MS) {
      this.spending.delete(key);
      return false;
    }
    return true;
  }

  private async build(
    vault: RoundedVault,
    direction: "allocate" | "redeem",
    inputs: { note: OwnedLeaf["note"]; leafIndex: number }[],
    totals: VaultTotals,
    split: bigint | undefined,
    tree: import("../scripts/join_split").ClientAssetTree
  ): Promise<{ body: VaultOpRequestBody; effect: bigint }> {
    const { request, sumIn, sumOut } = await buildVaultOpRequest({
      vaultId: vault.vaultId,
      direction,
      inputs,
      tree,
      rate: vaultConversionRate(totals, direction),
      ...(split === undefined ? {} : { split }),
      viewing: await this.viewing,
      compliancePublicKey: this.options.compliancePublicKey,
      signer: this.options.operator,
      artifacts: this.options.artifacts,
    });
    // Value into the vault, or out of it: what this conversion adds to the net.
    return { body: request, effect: direction === "allocate" ? sumIn : -sumOut };
  }

  private requireVault(vaultId: number): RoundedVault {
    const vault = this.vaults.get(vaultId);
    if (!vault) throw new Error(`vault ${vaultId} isn't rounded by this relayer`);
    return vault;
  }
}
