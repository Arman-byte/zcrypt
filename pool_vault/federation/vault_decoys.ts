// Decoy vault operations, for constant-rate submission.

import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { createHash, randomBytes, randomInt } from "crypto";

import type { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { dummyNoteCiphertext, poolAssetTreePda } from "../scripts/join_split";
import { POOL_TREE_LEVELS, shieldedPayloadHash } from "../scripts/sol_pool";
import { encryptComplianceEnvelope } from "../scripts/stealth";
import {
  JoinSplitProvingArtifacts,
} from "../scripts/join_split";
import {
  NOTE_TYPE_VALUE,
  buildTypedNote,
  generateVaultOpProof,
  liquidityVaultPda,
  randomDigestSalt,
  vaultOpExtDataHash,
  vaultConversionRate,
} from "../scripts/vault_op";
import { encodeVaultOpIntent } from "./vault_netting";


const randomField = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));

export interface VaultDecoySource {
  nextOp(vaultId: number): Promise<any | null>;
}

export class VaultOpDecoys implements VaultDecoySource {
  constructor(
    private readonly program: anchor.Program<SolZcashBridge>,
    /// Who submits it — the operator, as for every vault operation; bound into the proof like a user's.
    private readonly submitter: PublicKey,
    private readonly intentPubkeyRaw: Buffer,
    private readonly artifacts?: JoinSplitProvingArtifacts
  ) {}

  /// With its own read-only program client, for a process (serve.ts) that doesn't otherwise hold one.
  static create(options: {
    connection: import("@solana/web3.js").Connection;
    submitter: PublicKey;
    intentPubkeyRaw: Buffer;
  }): VaultOpDecoys {
    const { readFileSync } = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const idl = JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "sol_zcash_bridge.json"), "utf8"));
    const provider = new anchor.AnchorProvider(options.connection, {} as any, { commitment: "confirmed" });
    return new VaultOpDecoys(new anchor.Program<SolZcashBridge>(idl, provider), options.submitter, options.intentPubkeyRaw);
  }

  async nextOp(vaultId: number): Promise<any | null> {
    const vault: any = await this.program.account.liquidityVault.fetchNullable(
      liquidityVaultPda(this.program.programId, vaultId)
    );
    if (!vault || vault.sealed) return null;
    const shares = BigInt(vault.totalShares.toString());
    const deployed = BigInt(vault.deployed.toString());

    const redeem = shares > 0n && randomInt(2) === 1;
    const inType = redeem ? BigInt(vaultId) : NOTE_TYPE_VALUE;
    const outType = redeem ? NOTE_TYPE_VALUE : BigInt(vaultId);
    const rate = vaultConversionRate(
      { totalShares: shares, deployed, withdrawFeeBps: BigInt(vault.withdrawFeeBps ?? 0) },
      redeem ? "redeem" : "allocate"
    );
    if (rate === 0n) return null;

    const tree: any = await this.program.account.poolAssetTree.fetch(poolAssetTreePda(this.program.programId, vault.assetId));
    const root = BigInt("0x" + Buffer.from(tree.roots[tree.currentRootIndex]).toString("hex"));
    const zeros = Array(POOL_TREE_LEVELS).fill(0n);
    const fixedTree = { root: async () => root, path: async () => zeros };

    const empty = async () => ({
      note: await buildTypedNote({ amount: 0n, privateKey: randomField(), blinding: randomField(), type: inType }),
      // The nullifier binds the position, so a random one keeps two decoys' empty slots from ever colliding.
      leafIndex: randomInt(2 ** POOL_TREE_LEVELS),
    });
    const inputs: [any, any] = [await empty(), await empty()];
    const outputs: [any, any] = [
      await buildTypedNote({ amount: 0n, privateKey: randomField(), blinding: randomField(), type: outType }),
      await buildTypedNote({ amount: 0n, privateKey: randomField(), blinding: randomField(), type: outType }),
    ];

    const salt = randomDigestSalt();
    const intent = encryptComplianceEnvelope(this.intentPubkeyRaw, encodeVaultOpIntent({ sumIn: 0n, sumOut: 0n, salt }));
    const notes = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const ext = await vaultOpExtDataHash(vaultId, this.submitter, shieldedPayloadHash(intent), notes);
    const proof = await generateVaultOpProof(inputs, outputs, fixedTree as any, {
      inType,
      outType,
      rate,
      extDataHash: ext,
      digestSalt: salt,
      artifacts: this.artifacts,
    });

    return {
      vaultId,
      inType: Number(inType),
      outType: Number(outType),
      root: proof.root,
      nullifiers: proof.nullifiers,
      commitments: proof.commitments,
      notes: notes.map((n) => [...n]),
      amountDigest: proof.amountDigest,
      proofA: proof.proofA,
      proofB: proof.proofB,
      proofC: proof.proofC,
      ephemeralPubkey: [...intent.ephemeralPubkey],
      iv: [...intent.iv],
      ciphertext: [...intent.ciphertext],
      tag: [...intent.tag],
    };
  }
}

export async function liquidityVaultIds(
  connection: import("@solana/web3.js").Connection,
  programId: PublicKey
): Promise<number[]> {
  const discriminator = createHash("sha256").update("account:LiquidityVault").digest().subarray(0, 8);
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [{ memcmp: { offset: 0, bytes: anchor.utils.bytes.bs58.encode(discriminator) } }],
    dataSlice: { offset: 8, length: 1 },
  });
  return accounts.map((a) => a.account.data[0]).sort((a, b) => a - b);
}
