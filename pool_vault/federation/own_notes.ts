import { randomBytes } from "crypto";
import * as anchor from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";

import type { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import {
  AssetLeafSource,
  BuiltNote,
  ClientAssetTree,
  JoinSplitProvingArtifacts,
  NOTE_TYPE_VALUE,
  NoteViewingKey,
  emptyNote,
  encryptNote,
  generateJoinSplitProof,
  joinSplitExtDataHash,
  eventAuthorityPda,
  nullifierBucketAccounts,
  poolAssetTreePda,
  poolAssetVaultPda,
  splPoolAssetPda,
  tryDecryptNote,
} from "../scripts/join_split";
import { amountBeforeFee, poolDepositFee } from "../scripts/pool_fees";
import { typedNullifier } from "../scripts/vault_op";

export interface OwnedLeaf {
  note: BuiltNote & { type: bigint };
  leafIndex: number;
  /// Its nullifier, hex — what the feed's spent set holds.
  nullifier: string;
}

export interface OwnAssetState {
  tree: ClientAssetTree;
  synced: number;
  /// Every record address the asset has: the spent nullifiers.
  spent: Set<string>;
  owned: OwnedLeaf[];
}

export class OwnAssetNotes {
  private readonly states = new Map<number, OwnAssetState>();

  constructor(
    private readonly options: {
      programId: PublicKey;
      leaves: AssetLeafSource;
      viewing: Promise<NoteViewingKey>;
      /// Note types to look for: value, plus any vault's shares.
      types?: bigint[];
    }
  ) {}

  /// The asset's tree and this key's notes in it, brought up to the indexer.
  async sync(assetId: number): Promise<OwnAssetState> {
    let state = this.states.get(assetId);
    if (!state) {
      state = { tree: new ClientAssetTree(), synced: 0, spent: new Set(), owned: [] };
      this.states.set(assetId, state);
    }
    const viewing = await this.options.viewing;
    const types = this.options.types ?? [NOTE_TYPE_VALUE];
    for (;;) {
      let page;
      try {
        page = await this.options.leaves.assetLeaves(assetId, state.synced);
      } catch (err) {
        if ((err as { status?: number }).status === 404 && state.synced === 0) break;
        throw err;
      }
      page.leaves.forEach((entry, i) => {
        if (entry.index !== state!.synced + i) {
          throw new Error(`asset ${assetId} is missing leaf ${state!.synced + i} (got ${entry.index})`);
        }
      });
      await state.tree.insertMany(page.leaves.map((entry) => BigInt(`0x${entry.leaf}`)));
      for (const entry of page.leaves) {
        const commitment = BigInt(`0x${entry.leaf}`);
        state.spent.add(entry.nullifier);
        const note = await tryDecryptNote(viewing, Buffer.from(entry.note, "hex"), commitment, types);
        if (note) {
          const typed = { ...note, type: note.type ?? NOTE_TYPE_VALUE };
          const nullifier = await typedNullifier(typed, entry.index);
          state.owned.push({ note: typed, leafIndex: entry.index, nullifier: nullifier.toString(16).padStart(64, "0") });
        }
        state.synced++;
      }
      if (state.synced >= page.total || page.leaves.length === 0) break;
    }
    return state;
  }

  async syncPast(assetId: number, ownedBefore: number, timeoutMs = 60_000, pollMs = 500): Promise<OwnAssetState | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.sync(assetId);
      if (state.owned.length > ownedBefore) return state;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /// This key's notes of `type` the chain doesn't show spent.
  unspent(state: OwnAssetState, type: bigint = NOTE_TYPE_VALUE): OwnedLeaf[] {
    return state.owned.filter((leaf) => leaf.note.type === type && !state.spent.has(leaf.nullifier));
  }
}

export async function shieldToSelf(args: {
  program: anchor.Program<SolZcashBridge>;
  wallet: Keypair;
  viewing: NoteViewingKey;
  tree: ClientAssetTree;
  assetId: number;
  amount: bigint;
  feeOnTop?: boolean;
  artifacts?: JoinSplitProvingArtifacts;
}): Promise<string> {
  const instruction = await shieldInstruction({ ...args, depositor: args.wallet.publicKey });
  const program = args.program as unknown as { provider: anchor.AnchorProvider };
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), instruction);
  return program.provider.sendAndConfirm!(tx, [args.wallet]);
}

export async function shieldInstruction(args: {
  program: anchor.Program<SolZcashBridge>;
  depositor: PublicKey;
  viewing: NoteViewingKey;
  tree: ClientAssetTree;
  assetId: number;
  amount: bigint;
  feeOnTop?: boolean;
  artifacts?: JoinSplitProvingArtifacts;
}): Promise<TransactionInstruction> {
  const { depositor, viewing, assetId } = args;
  const program = args.program as unknown as { account: any; methods: any; programId: PublicKey };
  const programId = args.program.programId;
  const splPoolAsset = splPoolAssetPda(programId, assetId);
  const asset = await program.account.splPoolAsset.fetch(splPoolAsset);
  const federationConfig = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], programId)[0];
  const { operator } = await program.account.solFederationConfig.fetch(federationConfig);
  const bps = depositor.equals(operator) ? 0 : (asset.depositFeeBps as number);
  const amount = args.feeOnTop ? amountBeforeFee(args.amount, bps) : args.amount;
  const fee = poolDepositFee(amount, bps);
  const value = amount - fee;

  const funded = await encryptNote(viewing.address, value, viewing.privateKey);
  const empty = await encryptNote(viewing.address, 0n, viewing.privateKey);
  const notes = [funded.ciphertext, empty.ciphertext];
  const inputs: [any, any] = [
    { note: await emptyNote(randomField(), randomField()), leafIndex: 0 },
    { note: await emptyNote(randomField(), randomField()), leafIndex: 0 },
  ];
  const extDataHash = await joinSplitExtDataHash(assetId, depositor, 0n, Buffer.alloc(32), notes);
  const proof = await generateJoinSplitProof(inputs, [funded.note, empty.note], args.tree, extDataHash, {
    depositing: value,
    artifacts: args.artifacts,
  });

  return program.methods
    .poolDepositAsset(
      assetId,
      proof.root,
      proof.nullifiers,
      proof.commitments,
      notes.map((note) => [...note]),
      new anchor.BN(amount.toString()),
      new anchor.BN(fee.toString()),
      proof.proofA,
      proof.proofB,
      proof.proofC
    )
    .accounts({
      depositor,
      federationConfig,
      splPoolAsset,
      poolAssetTree: poolAssetTreePda(programId, assetId),
      mint: asset.mint,
      depositorTokenAccount: getAssociatedTokenAddressSync(asset.mint, depositor, true),
      poolTokenVault: poolAssetVaultPda(programId, assetId),
      ...nullifierBucketAccounts(programId, proof.nullifiers),
      feeTreasury: fee > 0n ? asset.feeTreasury : null,
      payer: null,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      eventAuthority: eventAuthorityPda(programId),
      program: programId,
    })
    .instruction();
}

/// A fresh field element for an empty input slot's key and blinding.
const randomField = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));
