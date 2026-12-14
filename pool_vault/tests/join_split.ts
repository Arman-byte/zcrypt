import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { randomBytes } from "crypto";
import { assert } from "chai";

import { Zcrypt } from "../target/types/zcrypt";
import {
  ShieldedPayload,
  UNCAPPED_TIER_LIMITS,
  programDataPda,
  sendWithLookupTable,
  shieldedPayloadHash,
} from "../scripts/sol_pool";
import { AssetLeafIndexer, parseJoinSplitOutputs } from "../federation/leaf_indexer";
import { UnsettledJoinSplitOp, planJoinSplitSettlement } from "../federation/planner";
import {
  complianceSharedSecret,
  decryptComplianceEnvelope,
  encryptComplianceEnvelope,
  genX25519Keypair,
  rawX25519Pubkey,
} from "../scripts/stealth";
import { VaultOpDecoys } from "../federation/vault_decoys";
import { runVaultWindows } from "../federation/vault_windows";
import { VaultChain } from "../federation/vault_chain";
import { FederationState } from "../federation/state";
import { VaultOpToNet, decodeVaultOpIntent, encodeVaultOpIntent, netWindow } from "../federation/vault_netting";
import { encodeAssetDepositMemo, parseAssetDepositMemo } from "../federation/memo";
import { AnchorSolanaActions } from "../federation/solana";
import { JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN } from "../federation/op_payload";
import { NO_RECIPIENT, PayoutOpening, openingArg, payoutCommitment, payoutSalt } from "../scripts/payout";
import { Relayer } from "../federation/relayer";
import {
  RATE_SCALE,
  allocateRate,
  buildTypedNote,
  generateVaultOpProof,
  liquidityVaultPda,
  randomDigestSalt,
  redeemRate,
  vaultOpExtDataHash,
  vaultOpRecordPda,
} from "../scripts/vault_op";
import { createLeafIndexerServer } from "../federation/leaf_indexer_server";
import {
  BuiltNote,
  ClientAssetTree,
  NoteViewingKey,
  buildNote,
  deriveNoteAddress,
  dummyNoteCiphertext,
  emptyNote,
  encryptNote,
  generateJoinSplitProof,
  joinSplitExtDataHash,
  bucketHolds,
  eventAuthorityPda,
  nullifierBucketAccounts,
  nullifierBucketPda,
  joinSplitOpRecordPda,
  poolAssetTreePda,
  poolAssetVaultPda,
  findOwnNotes,
  scanNotes,
  spendableNotes,
  splPoolAssetPda,
  syncAssetTree,
  tryDecryptNote,
} from "../scripts/join_split";

const ASSET_ID = 31;
const DEPOSIT = 1_000_000n;
const RELAYER_FEE = 1_000n;
/// SELF_SETTLE_DELAY_SECS under the `short-self-settle` feature, which run_join_split_tests.sh builds.
const TEST_SELF_SETTLE_DELAY_SECS = 10;

describe("hidden note values: the join-split pool", () => {
  const provider = anchor.AnchorProvider.local(process.env.ANCHOR_PROVIDER_URL, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = anchor.workspace.Zcrypt as Program<Zcrypt>;

  const federationConfig = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], program.programId)[0];
  const splPoolAsset = splPoolAssetPda(program.programId, ASSET_ID);
  const poolAssetTree = poolAssetTreePda(program.programId, ASSET_ID);
  const poolTokenVault = poolAssetVaultPda(program.programId, ASSET_ID);

  const authority = Keypair.generate();
  const operator = Keypair.generate();
  const relayer = Keypair.generate();
  /// The client's mirror of the on-chain tree.
  let tree = new ClientAssetTree();

  let mint: PublicKey;
  let payer: Keypair;
  let depositorAta: PublicKey;
  const federationKey = genX25519Keypair();

  /// The raw 32 bytes behind a Node X25519 private key, which is what `AnchorSolanaActions.create` takes.
  const rawX25519Private = (key: import("crypto").KeyObject): Buffer =>
    Buffer.from((key.export({ format: "jwk" }) as { d: string }).d, "base64url");

  /// The two notes the deposit creates, with where each landed.
  let held: { note: BuiltNote; leafIndex: number }[] = [];
  /// This wallet's note address, derived from a seed the way a real wallet derives it from a signature.
  let wallet: NoteViewingKey;
  let stranger: NoteViewingKey;

  const payload = (): ShieldedPayload => ({
    ephemeralPubkey: randomBytes(32),
    iv: randomBytes(12),
    ciphertext: randomBytes(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN),
    tag: randomBytes(16),
  });

  /// Fresh every time.
  const freshEmpty = () => emptyNote(randomKey(), randomKey());
  const randomKey = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));

  async function fund(key: PublicKey, sol = 2) {
    await provider.connection.confirmTransaction(
      await provider.connection.requestAirdrop(key, sol * LAMPORTS_PER_SOL),
      "confirmed"
    );
  }

  async function refusal(send: () => Promise<unknown>): Promise<string> {
    try {
      await send();
    } catch (err) {
      return String(err);
    }
    return "not refused";
  }

  async function deposit(
    amount: bigint,
    outputs: [BuiltNote, BuiltNote],
    notes: Buffer[],
    empties?: [BuiltNote, BuiltNote],
    options: {
      fee?: bigint;
      /// What the proof says arrives, when a test wants it to disagree.
      provedValue?: bigint;
      depositor?: Keypair;
      depositorTokenAccount?: PublicKey;
      feeTreasury?: PublicKey | null;
    } = {}
  ) {
    const fee = options.fee ?? 0n;
    const depositor = options.depositor ?? payer;
    const inputs: [any, any] = [
      { note: empties?.[0] ?? (await freshEmpty()), leafIndex: 0 },
      { note: empties?.[1] ?? (await freshEmpty()), leafIndex: 0 },
    ];
    const ext = await joinSplitExtDataHash(ASSET_ID, depositor.publicKey, 0n, Buffer.alloc(32), notes);
    const proof = await generateJoinSplitProof(inputs, outputs, tree, ext, {
      depositing: options.provedValue ?? amount - fee,
    });

    const call = program.methods
      .poolDepositAsset(
        ASSET_ID,
        proof.root,
        proof.nullifiers as any,
        proof.commitments as any,
        notes.map((n) => [...n]) as any,
        new anchor.BN(amount.toString()),
        new anchor.BN(fee.toString()),
        proof.proofA,
        proof.proofB,
        proof.proofC
      )
      .accounts({
        depositor: depositor.publicKey,
        federationConfig,
        splPoolAsset,
        poolAssetTree,
        mint,
        depositorTokenAccount: options.depositorTokenAccount ?? depositorAta,
        poolTokenVault,
        ...nullifierBucketAccounts(program.programId, proof.nullifiers),
        feeTreasury: options.feeTreasury ?? null,
        payer: null,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        eventAuthority: eventAuthorityPda(program.programId),
        program: program.programId,
      } as any)
      .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 })]);
    const signature =
      depositor === payer
        ? await call.rpc({ commitment: "confirmed" })
        : await anchor.web3.sendAndConfirmTransaction(
            provider.connection,
            Object.assign(await call.transaction(), { feePayer: depositor.publicKey }),
            [depositor],
            { commitment: "confirmed" }
          );

    // Mirror the two leaves the program just inserted, in its order.
    const indices = [await tree.insert(outputs[0].commitment), await tree.insert(outputs[1].commitment)];
    return { proof, indices, signature };
  }

  /// A spend, as the relayer submits it.
  async function spend(
    inputs: [{ note: BuiltNote; leafIndex: number }, { note: BuiltNote; leafIndex: number }],
    outputs: [BuiltNote, BuiltNote],
    owed: bigint,
    options: {
      fee?: bigint;
      declaredOwed?: bigint;
      commitments?: number[][];
      intent?: ShieldedPayload;
      notes?: Buffer[];
      sentNotes?: Buffer[];
      /// Who settlement must pay, and how much; omitted, the operation pays no wallet.
      payout?: { recipient: PublicKey; amount: bigint };
    } = {}
  ) {
    const fee = options.fee ?? RELAYER_FEE;
    const intent = options.intent ?? payload();
    const notes = options.notes ?? [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const sentNotes = options.sentNotes ?? notes;
    const opening: PayoutOpening = { recipient: NO_RECIPIENT, amount: 0n, ...options.payout, salt: randomBytes(16) };
    const commitment = payoutCommitment(opening);
    const ext = await joinSplitExtDataHash(ASSET_ID, relayer.publicKey, fee, shieldedPayloadHash(intent), notes, commitment);
    const proof = await generateJoinSplitProof(inputs, outputs, tree, ext, { owed });
    const commitments = options.commitments ?? proof.commitments;

    const instruction = await program.methods
      .shieldedJoinSplit(
        ASSET_ID,
        proof.root,
        proof.nullifiers as any,
        commitments as any,
        sentNotes.map((n) => [...n]) as any,
        new anchor.BN((options.declaredOwed ?? owed).toString()),
        new anchor.BN(fee.toString()),
        proof.proofA,
        proof.proofB,
        proof.proofC,
        [...intent.ephemeralPubkey],
        [...intent.iv],
        [...intent.ciphertext],
        [...intent.tag],
        [...commitment]
      )
      .accounts({
        relayer: relayer.publicKey,
        federationConfig,
        splPoolAsset,
        poolAssetTree,
        ...nullifierBucketAccounts(program.programId, proof.nullifiers),
        joinSplitOpRecord: joinSplitOpRecordPda(program.programId, proof.nullifiers[0]),
        systemProgram: SystemProgram.programId,
        eventAuthority: eventAuthorityPda(program.programId),
        program: program.programId,
      } as any)
      .instruction();

    const signature = await sendWithLookupTable(
      provider.connection,
      relayer,
      [ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), instruction],
      [
        federationConfig,
        splPoolAsset,
        poolAssetTree,
        joinSplitOpRecordPda(program.programId, proof.nullifiers[0]),
        SystemProgram.programId,
        eventAuthorityPda(program.programId),
      ]
    );
    return { proof, signature, opening };
  }

  before(async () => {
    payer = (provider.wallet as any).payer as Keypair;
    await Promise.all([fund(authority.publicKey), fund(operator.publicKey), fund(relayer.publicKey, 5)]);

    try {
      await program.methods
        .initializeFederation(authority.publicKey, operator.publicKey, [
          ...rawX25519Pubkey(federationKey.publicKey),
        ])
        .accountsPartial({
          payer: provider.wallet.publicKey,
          federationConfig,
          program: program.programId,
          programData: programDataPda(program.programId),
          systemProgram: SystemProgram.programId,
        })
        .rpc();
    } catch {
      // A federation config may already exist from another suite.
    }
    const config = await program.account.solFederationConfig.fetch(federationConfig);
    assert.isTrue(config.operator.equals(operator.publicKey), "this suite needs its own federation config");

    mint = await createMint(provider.connection, payer, payer.publicKey, null, 6);
    await program.methods
      .createSplPoolAsset(ASSET_ID, UNCAPPED_TIER_LIMITS)
      .accountsPartial({
        payer: provider.wallet.publicKey,
        federationConfig,
        authority: authority.publicKey,
        mint,
        splPoolAsset,
        poolAssetTree,
        poolTokenVault,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([authority])
      .rpc();

    depositorAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, payer.publicKey)).address;
    await mintTo(provider.connection, payer, mint, depositorAta, payer, Number(DEPOSIT) * 10);
  });

  it("shields tokens into two notes of hidden value, and the chain never sees the amounts", async () => {
    wallet = await deriveNoteAddress(randomBytes(32));
    stranger = await deriveNoteAddress(randomBytes(32));

    // Addressed to this wallet, with the encrypted note each output carries.
    const first = await encryptNote(wallet.address, 700_000n, wallet.privateKey);
    const second = await encryptNote(wallet.address, 300_000n, wallet.privateKey);
    const outputs: [BuiltNote, BuiltNote] = [first.note, second.note];
    const { proof, indices, signature } = await deposit(DEPOSIT, outputs, [first.ciphertext, second.ciphertext]);
    held = [
      { note: outputs[0], leafIndex: indices[0] },
      { note: outputs[1], leafIndex: indices[1] },
    ];

    const vault = await getAccount(provider.connection, poolTokenVault);
    assert.equal(vault.amount.toString(), DEPOSIT.toString(), "the vault holds exactly what was deposited");

    const onChainTree = await program.account.poolAssetTree.fetch(poolAssetTree);
    assert.equal(onChainTree.nextIndex, 2, "a join-split always inserts two leaves, whatever it meant");
    assert.equal(
      Buffer.from(await tree.rootBytes32()).toString("hex"),
      Buffer.from(onChainTree.roots[onChainTree.currentRootIndex]).toString("hex"),
      "the client's mirror of the tree matches the program's"
    );

    const tx = await provider.connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const [published] = parseJoinSplitOutputs(tx!, program.programId);
    assert.equal(published.assetId, ASSET_ID);
    assert.equal(published.firstLeafIndex, indices[0]);
    for (let i = 0; i < 2; i++) {
      assert.equal(published.commitments[i].toString("hex"), Buffer.from(proof.commitments[i]).toString("hex"));
      assert.equal(published.nullifiers[i].toString("hex"), Buffer.from(proof.nullifiers[i]).toString("hex"));
      assert.equal(published.notes[i].length, 56, "every output carries a note, whoever it is for");
    }
    assert.equal(published.notes[0].toString("hex"), first.ciphertext.toString("hex"));

    // Both nullifiers are in the spent set: an empty slot's are recorded like any others.
    const buckets = await Promise.all(
      proof.nullifiers.map((n) => provider.connection.getAccountInfo(nullifierBucketPda(program.programId, n)))
    );
    for (let i = 0; i < 2; i++) assert.isTrue(bucketHolds(buckets[i]!.data, proof.nullifiers[i]));

    const perNullifier =
      (await provider.connection.getMinimumBalanceForRentExemption(32 + 15)) -
      (await provider.connection.getMinimumBalanceForRentExemption(15));
    console.log(
      `      nullifier: 32 bytes, ${perNullifier} lamports (${(perNullifier / 1e9).toFixed(6)} SOL) — permanent, 2 per operation`
    );
    assert.equal(perNullifier, 32 * 6960, "a nullifier's permanent rent is its 32 bytes and nothing else");

    const written = [...buckets, await provider.connection.getAccountInfo(poolAssetTree)];
    for (const amount of [700_000n, 300_000n]) {
      const needle = Buffer.alloc(8);
      needle.writeBigUInt64LE(amount);
      for (const account of written) {
        assert.isFalse(
          account!.data.includes(needle),
          `a note amount (${amount}) must not appear in any account this deposit wrote`
        );
      }
    }
  });

  it("spends both notes, creates two more, and publishes only what left the pool", async () => {
    const toStranger = await encryptNote(stranger.address, 250_000n);
    const change = await encryptNote(wallet.address, 739_000n, wallet.privateKey);
    const outputs: [BuiltNote, BuiltNote] = [toStranger.note, change.note];
    const owed = 11_000n;
    const { proof, signature, opening } = await spend([held[0], held[1]], outputs, owed, {
      notes: [toStranger.ciphertext, change.ciphertext],
      payout: { recipient: withdrawalWallet.publicKey, amount: owed - RELAYER_FEE },
    });
    const indices = [await tree.insert(outputs[0].commitment), await tree.insert(outputs[1].commitment)];

    const executed = await provider.connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const used = executed!.meta!.computeUnitsConsumed!;
    console.log(`      shielded_join_split: ${used} compute units`);
    assert.isBelow(used, 1_400_000, "a spend has to fit one transaction's compute budget");

    const record = await program.account.joinSplitOpRecord.fetch(
      joinSplitOpRecordPda(program.programId, proof.nullifiers[0])
    );
    assert.equal(record.owed.toString(), owed.toString(), "what the vault owes is public");
    assert.equal(record.fee.toString(), RELAYER_FEE.toString());
    assert.equal(record.assetId, ASSET_ID);
    assert.isTrue(record.payer.equals(relayer.publicKey), "the relayer gets its rent back at settlement");

    const onChainTree = await program.account.poolAssetTree.fetch(poolAssetTree);
    assert.equal(onChainTree.nextIndex, 4, "two more leaves, the same as any other action");
    assert.equal(
      Buffer.from(await tree.rootBytes32()).toString("hex"),
      Buffer.from(onChainTree.roots[onChainTree.currentRootIndex]).toString("hex")
    );

    const vault = await getAccount(provider.connection, poolTokenVault);
    assert.equal(vault.amount.toString(), DEPOSIT.toString());

    assert.deepEqual(Buffer.from(record.payoutCommitment), payoutCommitment(opening), "who it pays is committed, not shown");

    spent = { proof, outputs, indices, opening };
  });

  /// What the spend above produced, for the tests that try to abuse it.
  let spent: { proof: any; outputs: [BuiltNote, BuiltNote]; indices: number[]; opening: PayoutOpening };
  /// The stealth wallet that spend withdraws to.
  const withdrawalWallet = Keypair.generate();

  it("refuses to spend either note a second time", async () => {
    const outputs: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 1n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 988_999n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const error = await refusal(() => spend([held[0], held[1]], outputs, 11_000n));
    assert.notEqual(error, "not refused");
    assert.match(error, /NullifierAlreadySpent|already in use/, `unexpected error: ${error}`);
  });

  it("★ cannot be paid more than the notes are worth: the amount is bound to the proof", async () => {
    const fresh: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 400_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 328_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const inputs = await changeAndEmpty();
    const error = await refusal(() =>
      spend(inputs, fresh, 11_000n, { declaredOwed: 900_000n })
    );
    assert.notEqual(error, "not refused");
    assert.match(error, /InvalidJoinSplitProof/, `unexpected error: ${error}`);
  });

  it("★ cannot mint value: a join-split that does not balance has no proof", async () => {
    // The other half of the same claim, from the client's side.
    const tooRich: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 900_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 900_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const inputs = await changeAndEmpty();
    const error = await refusal(() => spend(inputs, tooRich, 0n));
    assert.match(error, /does not balance/, `unexpected error: ${error}`);
  });

  it("refuses a commitment the proof did not constrain", async () => {
    const fresh: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 400_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 328_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const smuggled = await buildNote({ amount: 739_000n, privateKey: randomKey(), blinding: randomKey() });
    const inputs = await changeAndEmpty();
    const error = await refusal(() =>
      spend(inputs, fresh, 11_000n, {
        commitments: [
          [...Buffer.from(smuggled.commitment.toString(16).padStart(64, "0"), "hex")],
          [...Buffer.from(fresh[1].commitment.toString(16).padStart(64, "0"), "hex")],
        ],
      })
    );
    assert.notEqual(error, "not refused");
    assert.match(error, /InvalidJoinSplitProof/, `unexpected error: ${error}`);
  });

  it("refuses a relayer fee larger than what the operation takes out", async () => {
    const fresh: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 400_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 338_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const inputs = await changeAndEmpty();
    const error = await refusal(() => spend(inputs, fresh, 1_000n, { fee: 5_000n }));
    assert.notEqual(error, "not refused");
    assert.match(error, /FeeExceedsOwed/, `unexpected error: ${error}`);
  });

  it("refuses two identical output commitments", async () => {
    const twin = await buildNote({ amount: 369_500n, privateKey: randomKey(), blinding: randomKey() });
    const bytes = [...Buffer.from(twin.commitment.toString(16).padStart(64, "0"), "hex")];
    const inputs = await changeAndEmpty();
    const error = await refusal(() =>
      spend(inputs, [twin, twin], 0n, { commitments: [bytes, bytes] })
    );
    assert.notEqual(error, "not refused");
    assert.match(error, /DuplicateOutputCommitment/, `unexpected error: ${error}`);
  });

  const CHANGE = 739_000n;
  async function changeAndEmpty(): Promise<[any, any]> {
    return [
      { note: spent.outputs[1], leafIndex: spent.indices[1] },
      { note: await freshEmpty(), leafIndex: 0 },
    ];
  }

  it("★ a wallet finds its own notes from its seed alone, and a stranger's finds nothing", async () => {
    const synced = await syncAssetTree(
      new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }),
      ASSET_ID
    );
    const leaves = synced.leaves.map((leaf) => ({
      commitment: leaf.commitment,
      leafIndex: leaf.index,
      noteCiphertext: leaf.noteCiphertext,
    }));
    assert.isAtLeast(leaves.length, 4, "two outputs from the deposit and two from the spend");

    const mine = await scanNotes(wallet, leaves);
    const amounts = mine.map((m) => m.note.amount).sort((a, b) => Number(a - b));
    assert.deepEqual(amounts, [300_000n, 700_000n, CHANGE].sort((a, b) => Number(a - b)));

    for (const { note } of mine) {
      assert.equal(
        note.commitment,
        (await buildNote({ amount: note.amount, privateKey: wallet.privateKey, blinding: note.blinding }))
          .commitment
      );
    }

    // And the stranger sees only the one note actually addressed to them.
    const theirs = await scanNotes(stranger, leaves);
    assert.deepEqual(
      theirs.map((t) => t.note.amount),
      [250_000n],
      "a viewing key opens its own notes and no others"
    );
  });

  it("refuses an encrypted note the proof did not bind", async () => {
    const fresh: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 400_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 328_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const bound = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const inputs = await changeAndEmpty();
    const error = await refusal(() =>
      spend(inputs, fresh, 11_000n, {
        notes: bound,
        sentNotes: [dummyNoteCiphertext(), bound[1]],
      })
    );
    assert.notEqual(error, "not refused");
    assert.match(error, /InvalidJoinSplitProof/, `unexpected error: ${error}`);
  });

  it("an encrypted note that doesn't match its commitment is not treated as ours", async () => {
    // A sender can always encrypt one thing and commit to another.
    const honest = await encryptNote(wallet.address, 5_000n, wallet.privateKey);
    const wrongCommitment = honest.note.commitment + 1n;
    assert.isNull(
      await tryDecryptNote(wallet, honest.ciphertext, wrongCommitment),
      "a note whose ciphertext and commitment disagree is rejected"
    );
    assert.isNotNull(
      await tryDecryptNote(wallet, honest.ciphertext, honest.note.commitment),
      "and the honest one is still accepted"
    );
  });

  it("★ the indexer serves everything a wallet needs, and nothing about any note", async () => {
    // The last piece of recovery.
    const indexer = new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 });
    const synced = await syncAssetTree(indexer, ASSET_ID);

    assert.equal(synced.leaves.length, 4, "two outputs from the deposit, two from the spend");
    const onChainTree = await program.account.poolAssetTree.fetch(poolAssetTree);
    assert.equal(
      Buffer.from(await synced.tree.rootBytes32()).toString("hex"),
      Buffer.from(onChainTree.roots[onChainTree.currentRootIndex]).toString("hex"),
      "the tree rebuilt from the indexer matches the one on chain"
    );

    const mine = await spendableNotes(wallet, synced, program.programId);
    assert.deepEqual(
      mine.map((m) => m.note.amount),
      [CHANGE],
      "the two deposit notes were spent; only the change is left to spend"
    );
    // And the spent ones are still found, just marked — a wallet showing a history needs them.
    const all = await findOwnNotes(wallet, synced, program.programId);
    assert.deepEqual(
      all.map((a) => a.spent).sort(),
      [false, true, true],
      "three notes ours, two of them already spent"
    );

    const theirs = await spendableNotes(stranger, synced, program.programId);
    assert.deepEqual(theirs.map((t) => t.note.amount), [250_000n]);
  });

  it("the indexer refuses to answer anything about a particular note", async () => {
    // The API that would undo the whole design is `?note=` or `?leaf=`.
    const indexer = new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 });
    const server = createLeafIndexerServer(indexer);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    try {
      for (const query of ["note=abc", "leaf=abc", "commitment=abc", "nullifier=abc"]) {
        const response = await fetch(`http://127.0.0.1:${port}/v1/asset-leaves?asset=${ASSET_ID}&${query}`);
        assert.equal(response.status, 400, `?${query} must be refused`);
      }
      // The honest request works, and carries the notes.
      const ok = await fetch(`http://127.0.0.1:${port}/v1/asset-leaves?asset=${ASSET_ID}`);
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as any;
      assert.equal(body.leaves.length, 4);
      assert.equal(body.leaves[0].note.length, 112, "56 bytes of encrypted note, hex");
      assert.equal(body.leaves[0].nullifier.length, 64, "each leaf carries its paired input's nullifier");
    } finally {
      server.close();
    }
  });

  it("★ the app's own hand-built deposit instruction is one the program accepts", async () => {
    const { poolDepositAssetInstruction } = await import("../app/src/pool/asset_deposit");

    const first = await encryptNote(wallet.address, 30_000n, wallet.privateKey);
    const second = await encryptNote(wallet.address, 20_000n, wallet.privateKey);
    const notes = [first.ciphertext, second.ciphertext];
    const inputs: [any, any] = [
      { note: await freshEmpty(), leafIndex: 0 },
      { note: await freshEmpty(), leafIndex: 0 },
    ];
    const ext = await joinSplitExtDataHash(ASSET_ID, payer.publicKey, 0n, Buffer.alloc(32), notes);
    const proof = await generateJoinSplitProof(inputs, [first.note, second.note], tree, ext, {
      depositing: 50_000n,
    });

    const instruction = poolDepositAssetInstruction({
      programId: program.programId,
      depositor: payer.publicKey,
      asset: { assetId: ASSET_ID, mint },
      amount: 50_000n,
      proof: { ...proof, noteCiphertexts: notes.map((n) => n.toString("hex")) },
    });

    const before = (await getAccount(provider.connection, poolTokenVault)).amount;
    const transaction = new anchor.web3.Transaction()
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }))
      .add(instruction);
    await anchor.web3.sendAndConfirmTransaction(provider.connection, transaction, [payer]);

    await tree.insert(first.note.commitment);
    await tree.insert(second.note.commitment);
    assert.equal(
      ((await getAccount(provider.connection, poolTokenVault)).amount - before).toString(),
      "50000",
      "the amount the page encoded is the amount that arrived"
    );
  });

  it("★ a wallet with no SOL deposits when someone else pays (the NEAR Intents way in)", async () => {
    // NEAR pays ZEC into a fresh stealth wallet that holds no SOL.
    const { poolDepositAssetInstruction } = await import("../app/src/pool/asset_deposit");
    const stealth = Keypair.generate();
    const stealthAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, stealth.publicKey)).address;
    await mintTo(provider.connection, payer, mint, stealthAta, payer, 40_000);

    const only = await encryptNote(wallet.address, 40_000n, wallet.privateKey);
    const notes = [only.ciphertext, dummyNoteCiphertext()];
    const inputs: [any, any] = [
      { note: await freshEmpty(), leafIndex: 0 },
      { note: await freshEmpty(), leafIndex: 0 },
    ];
    const outputs: [BuiltNote, BuiltNote] = [only.note, (await encryptNote(wallet.address, 0n, wallet.privateKey)).note];
    const ext = await joinSplitExtDataHash(ASSET_ID, stealth.publicKey, 0n, Buffer.alloc(32), notes);
    const proof = await generateJoinSplitProof(inputs, outputs, tree, ext, { depositing: 40_000n });

    const transaction = new anchor.web3.Transaction({ feePayer: payer.publicKey })
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }))
      .add(
        poolDepositAssetInstruction({
          programId: program.programId,
          depositor: stealth.publicKey,
          asset: { assetId: ASSET_ID, mint },
          amount: 40_000n,
          proof: { ...proof, noteCiphertexts: notes.map((n) => n.toString("hex")) },
          payer: payer.publicKey,
        })
      );
    await anchor.web3.sendAndConfirmTransaction(provider.connection, transaction, [payer, stealth]);
    await tree.insert(outputs[0].commitment);
    await tree.insert(outputs[1].commitment);

    assert.equal(await provider.connection.getBalance(stealth.publicKey), 0, "the wallet never needed SOL");
    assert.equal((await getAccount(provider.connection, stealthAta)).amount.toString(), "0");
  });

  it("★ the relayer carries a join-split, and refuses what it shouldn't", async () => {
    const relayerApi = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      minFee: () => RELAYER_FEE,
    });

    // A fresh note to spend, so this test doesn't depend on the others' order.
    const fresh = await encryptNote(wallet.address, 50_000n, wallet.privateKey);
    const funded = await deposit(50_000n, [fresh.note, (await encryptNote(wallet.address, 0n, wallet.privateKey)).note], [
      fresh.ciphertext,
      dummyNoteCiphertext(),
    ]);

    const inputs: [any, any] = [
      { note: fresh.note, leafIndex: funded.indices[0] },
      { note: await freshEmpty(), leafIndex: 0 },
    ];
    const outputs: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 0n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 47_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const notes = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const intent = payload();
    const commitment = payoutCommitment({ recipient: NO_RECIPIENT, amount: 0n, salt: randomBytes(16) });
    const ext = await joinSplitExtDataHash(
      ASSET_ID,
      relayer.publicKey,
      RELAYER_FEE,
      shieldedPayloadHash(intent),
      notes,
      commitment
    );
    const proof = await generateJoinSplitProof(inputs, outputs, tree, ext, { owed: 3_000n });

    const body = {
      assetId: ASSET_ID,
      root: proof.root,
      nullifiers: proof.nullifiers,
      commitments: proof.commitments,
      notes: notes.map((n) => [...n]),
      owed: "3000",
      fee: RELAYER_FEE.toString(),
      proofA: proof.proofA,
      proofB: proof.proofB,
      proofC: proof.proofC,
      ephemeralPubkey: [...intent.ephemeralPubkey],
      iv: [...intent.iv],
      ciphertext: [...intent.ciphertext],
      tag: [...intent.tag],
      payoutCommitment: [...commitment],
    };

    const refuse = async (over: Record<string, unknown>) => {
      try {
        await relayerApi.joinSplit({ ...body, ...over });
        return "not refused";
      } catch (err) {
        return String(err);
      }
    };
    assert.match(await refuse({ fee: "9000" }), /fee exceeds/);
    assert.match(await refuse({ owed: "40000" }), /InvalidJoinSplitProof/);
    assert.match(await refuse({ payoutCommitment: [...randomBytes(32)] }), /InvalidJoinSplitProof/, "who it pays is bound to the proof");
    assert.match(await refuse({ notes: [[...notes[0]], [1, 2, 3]] }), /notes\[1\] must be 56 bytes/);

    // And the honest one goes through.
    const signature = await relayerApi.joinSplit(body);
    assert.isString(signature);
    const sent = await provider.connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const size = sent!.transaction.message.serialize().length + 1 + 64;
    console.log(`      join-split transaction: ${size} bytes of 1232 (${1232 - size} to spare)`);
    assert.isBelow(size, 1232, "a join-split has to fit one transaction");
    await tree.insert(outputs[0].commitment);
    await tree.insert(outputs[1].commitment);

    const record = await program.account.joinSplitOpRecord.fetch(
      joinSplitOpRecordPda(program.programId, proof.nullifiers[0])
    );
    assert.equal(record.owed.toString(), "3000");
    assert.isTrue(record.payer.equals(relayer.publicKey), "the relayer fronted the rent, not the user");

    // The same note twice is refused without reaching the chain.
    assert.match(await refuse({}), /already been spent/);
  });

  it("★ the app's own spend, end to end: worker → relayer → program", async () => {
    // The seam nothing else covers.
    const { perform } = await import("../app/src/pool/work");
    const { deriveNoteSeed } = await import("../scripts/note_derivation");
    const { JOIN_SPLIT_ARTIFACT_FILES } = await import("../scripts/join_split");

    // A wallet the worker derives for itself, funded through a deposit.
    const signature = new Uint8Array(randomBytes(64));
    const noCircuit = async (): Promise<never> => {
      throw new Error("this job should not need the circuit");
    };
    await perform({ kind: "open", signature }, noCircuit);
    const appWallet = await deriveNoteAddress(deriveNoteSeed(signature));

    const funded = await encryptNote(appWallet.address, 80_000n);
    const spare = await encryptNote(appWallet.address, 0n);
    const { indices } = await deposit(80_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);

    const synced = await syncAssetTree(
      new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }),
      ASSET_ID
    );
    const config = await program.account.solFederationConfig.fetch(federationConfig);

    const proved = (await perform(
      {
        kind: "join-split-prove",
        assetId: ASSET_ID,
        leaves: synced.leaves.map((leaf) => leaf.commitment.toString(16).padStart(64, "0")),
        notes: synced.leaves.map((leaf) => leaf.noteCiphertext.toString("hex")),
        spend: [indices[0]],
        owed: (RELAYER_FEE + 4_000n).toString(),
        signer: relayer.publicKey.toBase58(),
        fee: RELAYER_FEE.toString(),
        payoutAmount: "4000",
        intent: { action: 1 /* WithdrawToSolana */ },
        compliancePublicKey: Uint8Array.from(config.complianceViewingPubkey),
        artifacts: JOIN_SPLIT_ARTIFACT_FILES,
      },
      noCircuit
    )) as any;

    assert.isString(proved.destination, "a withdrawal names the stealth wallet the worker derived");

    const relayerApi = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      minFee: () => RELAYER_FEE,
    });
    const sent = await relayerApi.joinSplit({
      assetId: ASSET_ID,
      root: proved.root,
      nullifiers: proved.nullifiers,
      commitments: proved.commitments,
      notes: proved.noteCiphertexts.map((note: string) => [...Buffer.from(note, "hex")]),
      owed: (RELAYER_FEE + 4_000n).toString(),
      fee: RELAYER_FEE.toString(),
      proofA: proved.proofA,
      proofB: proved.proofB,
      proofC: proved.proofC,
      ephemeralPubkey: proved.ephemeralPubkey,
      iv: proved.iv,
      ciphertext: proved.ciphertext,
      tag: proved.tag,
      payoutCommitment: proved.payoutCommitment,
    });
    assert.isString(sent);
    await tree.insert(BigInt(`0x${Buffer.from(proved.commitments[0]).toString("hex")}`));
    await tree.insert(BigInt(`0x${Buffer.from(proved.commitments[1]).toString("hex")}`));

    const record = await program.account.joinSplitOpRecord.fetch(
      joinSplitOpRecordPda(program.programId, proved.nullifiers[0])
    );
    assert.equal(record.owed.toString(), (RELAYER_FEE + 4_000n).toString());

    const { decryptComplianceEnvelope } = await import("../scripts/stealth");
    const { decodeJoinSplitPayload } = await import("../federation/op_payload");
    const plaintext = decryptComplianceEnvelope(federationKey.privateKey, {
      ephemeralPubkey: Buffer.from(record.ephemeralPubkey),
      iv: Buffer.from(record.iv),
      ciphertext: Buffer.from(record.ciphertext),
      tag: Buffer.from(record.tag),
    });
    const intent = decodeJoinSplitPayload(plaintext);
    assert.equal(intent.action, 1, "a withdrawal");
    assert.equal(intent.recipient, proved.destination, "paying the stealth wallet the worker derived");
    assert.equal(intent.payoutAmount, 4_000n, "the amount it committed to");
    assert.deepEqual(
      Buffer.from(record.payoutCommitment),
      payoutCommitment({
        recipient: new PublicKey(proved.destination),
        amount: 4_000n,
        salt: payoutSalt(
          complianceSharedSecret(federationKey.privateKey, Buffer.from(record.ephemeralPubkey)),
          Buffer.from(record.ephemeralPubkey)
        ),
      }),
      "and the intent opens the record's commitment, so the operator can settle it and nothing else"
    );
  });

  it("★ a Zcash deposit: the federation makes the note, and only the depositor can find it", async () => {
    // The entry path the product actually exists for.
    const memo = encodeAssetDepositMemo({
      assetId: ASSET_ID,
      notePubkey: Buffer.from(wallet.address.notePubkey.toString(16).padStart(64, "0"), "hex"),
      viewPubkey: wallet.address.viewPubkey,
      refundAddress: "u1exampleexampleexampleexampleexampleexampleexampleexampleexample",
    });
    assert.isAtMost(Buffer.byteLength(memo), 512, "it has to fit in a Zcash memo");

    const parsed = parseAssetDepositMemo(memo);
    assert.isNotNull(parsed);
    assert.equal(parsed!.assetId, ASSET_ID);

    const federationAta = (
      await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, operator.publicKey)
    ).address;
    await mintTo(provider.connection, payer, mint, federationAta, payer, 200_000);

    const actions = AnchorSolanaActions.create({
      connection: provider.connection,
      wallet: operator,
      complianceKeyRaw: rawX25519Private(federationKey.privateKey),
      zecMint: mint,
      usdcMint: mint,
      swapSlippageBps: 50,
    });
    assert.equal(await actions.poolAssetKind(ASSET_ID), "ZEC", "this deployment's ZEC is this mint");
    const elsewhere = AnchorSolanaActions.create({
      connection: provider.connection,
      wallet: operator,
      complianceKeyRaw: rawX25519Private(federationKey.privateKey),
      zecMint: Keypair.generate().publicKey,
      usdcMint: mint,
      swapSlippageBps: 50,
    });
    assert.equal(await elsewhere.poolAssetKind(ASSET_ID), "USDC", "a federation whose ZEC is another mint sees no ZEC here");
    assert.isNull(await actions.poolAssetKind(200), "an asset that doesn't exist is no asset at all");

    const signature = await actions.depositAssetNote(ASSET_ID, parsed!, 120_000n, "zcash:txid:0");
    assert.isString(signature);

    // And the depositor finds it by scanning, with nothing handed back.
    const synced = await syncAssetTree(
      new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }),
      ASSET_ID
    );
    const mine = await spendableNotes(wallet, synced, program.programId);
    assert.include(
      mine.map((note) => note.note.amount),
      120_000n,
      "the deposited note is in the wallet's own scan"
    );
    const theirs = await spendableNotes(stranger, synced, program.programId);
    assert.notInclude(theirs.map((note) => note.note.amount), 120_000n, "and in nobody else's");

    for (const leaf of synced.leaves.slice(await treeLength())) await tree.insert(leaf.commitment);
  });

  /// How many leaves this suite's mirror already holds.
  async function treeLength(): Promise<number> {
    const onChain = await program.account.poolAssetTree.fetch(poolAssetTree);
    return onChain.nextIndex - 2; // the two this deposit just added
  }

  it("★ the round trip closes: a withdrawn stealth wallet re-shields what it holds", async () => {
    // The last leg.
    const { perform } = await import("../app/src/pool/work");
    const { reshieldAssetFromStealth } = await import("../app/src/pool/asset_deposit");
    const { deriveNoteSeed } = await import("../scripts/note_derivation");
    const { JOIN_SPLIT_ARTIFACT_FILES } = await import("../scripts/join_split");
    const { deriveMetaAddress, deriveOwnStealthPayment } = await import("../scripts/stealth");

    const signature = new Uint8Array(randomBytes(64));
    const noCircuit = async (): Promise<never> => {
      throw new Error("this job should not need the circuit");
    };
    await perform({ kind: "open", signature }, noCircuit);
    const seed = deriveNoteSeed(signature);
    const owner = await deriveNoteAddress(seed);

    const LEAF_INDEX = 0;
    const stealth = deriveOwnStealthPayment(seed, deriveMetaAddress(seed), LEAF_INDEX);
    const stealthAta = (
      await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, stealth.destination, true)
    ).address;
    await mintTo(provider.connection, payer, mint, stealthAta, payer, 37_000);
    await provider.connection.confirmTransaction(
      await provider.connection.requestAirdrop(stealth.destination, LAMPORTS_PER_SOL),
      "confirmed"
    );

    const synced = await syncAssetTree(
      new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }),
      ASSET_ID
    );
    const proof = (await perform(
      {
        kind: "join-split-prove",
        assetId: ASSET_ID,
        leaves: synced.leaves.map((leaf) => leaf.commitment.toString(16).padStart(64, "0")),
        notes: synced.leaves.map((leaf) => leaf.noteCiphertext.toString("hex")),
        spend: [],
        owed: "0",
        depositing: "37000",
        signer: stealth.destination.toBase58(),
        fee: "0",
        artifacts: JOIN_SPLIT_ARTIFACT_FILES,
      },
      noCircuit
    )) as any;

    await reshieldAssetFromStealth({
      connection: provider.connection,
      programId: program.programId,
      wallet: stealth.destination,
      asset: { assetId: ASSET_ID, mint },
      amount: 37_000n,
      proof,
      // The scalar never leaves the worker; this is the only thing that can move those funds.
      sign: async (message) => {
        const result = (await perform({ kind: "sign-stealth", index: LEAF_INDEX, message }, noCircuit)) as any;
        return { signature: result.signature, destination: result.destination };
      },
    });

    assert.equal(
      (await getAccount(provider.connection, stealthAta)).amount.toString(),
      "0",
      "the stealth wallet paid everything back in"
    );
    const after = await syncAssetTree(
      new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }),
      ASSET_ID
    );
    const mine = await spendableNotes(owner, after, program.programId);
    assert.include(mine.map((note) => note.note.amount), 37_000n, "and it is a note again");

    for (const leaf of after.leaves.slice(synced.leaves.length)) await tree.insert(leaf.commitment);
  });

  const VAULT_ID = 9;
  const liquidityVault = liquidityVaultPda(program.programId, VAULT_ID);
  /// The share notes the allocation creates, with where each landed, for the redemption to spend.
  let heldShares: { note: any; leafIndex: number }[] = [];

  async function vaultOp(
    inputs: [any, any],
    outputs: [any, any],
    inType: number,
    outType: number,
    rate: bigint,
    signer: Keypair = operator,
    /// What the intent CLAIMS was allocated, when a test needs it to lie.
    claimedSumIn?: bigint
  ) {
    const sumIn = inputs.reduce((a, i) => a + i.note.amount, 0n);
    const sumOut = outputs.reduce((a: bigint, o: any) => a + o.amount, 0n);
    const salt = randomDigestSalt();
    const intent: ShieldedPayload = encryptComplianceEnvelope(
      rawX25519Pubkey(federationKey.publicKey),
      encodeVaultOpIntent({ sumIn: claimedSumIn ?? sumIn, sumOut, salt })
    );
    const notes = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const ext = await vaultOpExtDataHash(VAULT_ID, signer.publicKey, shieldedPayloadHash(intent), notes);
    const proof = await generateVaultOpProof(inputs, outputs, tree, {
      inType: BigInt(inType),
      outType: BigInt(outType),
      rate,
      extDataHash: ext,
      digestSalt: salt,
    });
    const accounts = [
      federationConfig,
      liquidityVault,
      splPoolAsset,
      poolAssetTree,
      nullifierBucketPda(program.programId, proof.nullifiers[0]),
      nullifierBucketPda(program.programId, proof.nullifiers[1]),
      vaultOpRecordPda(program.programId, proof.nullifiers[0]),
      SystemProgram.programId,
      eventAuthorityPda(program.programId),
    ];
    const instruction = await program.methods
      .shieldedVaultOp(
        VAULT_ID,
        proof.root,
        proof.nullifiers as any,
        proof.commitments as any,
        notes.map((n) => [...n]) as any,
        inType,
        outType,
        proof.amountDigest,
        proof.proofA,
        proof.proofB,
        proof.proofC,
        [...intent.ephemeralPubkey],
        [...intent.iv],
        [...intent.ciphertext] as any,
        [...intent.tag]
      )
      .accounts({
        relayer: signer.publicKey,
        federationConfig,
        liquidityVault,
        splPoolAsset,
        poolAssetTree,
        nullifierBucket0: accounts[4],
        nullifierBucket1: accounts[5],
        vaultOpRecord: accounts[6],
        systemProgram: SystemProgram.programId,
        eventAuthority: accounts[8],
        program: program.programId,
      } as any)
      .instruction();
    const send = () =>
      sendWithLookupTable(
        provider.connection,
        signer,
        [ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }), instruction],
        accounts
      );
    /// The same operation as a `/v1/vault-op` request.
    const request = {
      vaultId: VAULT_ID,
      inType,
      outType,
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
    return { proof, send, record: accounts[6], request };
  }

  const window = {
    seal: () =>
      program.methods
        .sealVaultWindow()
        .accountsPartial({ operator: operator.publicKey, federationConfig, liquidityVault })
        .signers([operator])
        .rpc(),
    net: (netValue: bigint, netShares: bigint) =>
      program.methods
        .netVaultWindow(new anchor.BN(netValue.toString()), new anchor.BN(netShares.toString()))
        .accountsPartial({ operator: operator.publicKey, federationConfig, liquidityVault })
        .signers([operator])
        .rpc(),
    mark: () => markInstruction().then((ix) => provider.sendAndConfirm(new anchor.web3.Transaction().add(ix), [operator])),
  };

  /// The mark, computed on chain.
  const U128_MAX = new anchor.BN(1).shln(128).subn(1);
  const markInstruction = () =>
    program.methods
      .markLiquidityVault(new anchor.BN(0), U128_MAX)
      .accountsPartial({
        operator: operator.publicKey,
        federationConfig,
        liquidityVault,
        whirlpool: null,
        position: null,
        vaultTokenA: null,
        vaultTokenB: null,
        oracleA: null,
        oracleB: null,
      })
      .instruction();

  async function closeAndNet() {
    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    const records = (await program.account.vaultOpRecord.all()).filter((r) => r.account.vaultId === VAULT_ID);
    const ops: VaultOpToNet[] = records.map(({ account }) => ({
      inType: account.inType,
      outType: account.outType,
      rate: BigInt(account.rate.toString()),
      amountDigest: BigInt("0x" + Buffer.from(account.amountDigest).toString("hex")),
      intent: decodeVaultOpIntent(
        decryptComplianceEnvelope(federationKey.privateKey, {
          ephemeralPubkey: Buffer.from(account.ephemeralPubkey),
          iv: Buffer.from(account.iv),
          ciphertext: Buffer.from(account.ciphertext),
          tag: Buffer.from(account.tag),
        })
      ),
    }));
    const net = await netWindow(
      VAULT_ID,
      { totalShares: BigInt(vault.totalShares.toString()), deployed: BigInt(vault.deployed.toString()) },
      ops
    );
    await program.methods
      .closeVaultOps()
      .accountsPartial({ operator: operator.publicKey, federationConfig, liquidityVault })
      .remainingAccounts([
        ...records.map((r) => ({ pubkey: r.publicKey, isSigner: false, isWritable: true })),
        ...records.map((r) => ({ pubkey: r.account.payer, isSigner: false, isWritable: true })),
      ])
      .signers([operator])
      .rpc();
    return { net, closed: records.map((r) => r.publicKey) };
  }

  it("★ allocates into a vault without publishing the amount", async () => {
    await program.methods
      .createLiquidityVault(VAULT_ID, 0, Keypair.generate().publicKey, -4000, 4000)
      .accountsPartial({
        payer: provider.wallet.publicKey,
        federationConfig,
        authority: authority.publicKey,
        splPoolAsset,
        liquidityVault,
        systemProgram: SystemProgram.programId,
      })
      .signers([authority])
      .rpc();

    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.totalShares.toString(), "0", "a fresh vault has no shares");
    assert.equal(vault.deployed.toString(), "0");

    // A note of this wallet's to allocate.
    const funded = await encryptNote(wallet.address, 40_000n, wallet.privateKey);
    const spare = await encryptNote(wallet.address, 0n, wallet.privateKey);
    const { indices } = await deposit(40_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);

    // An empty vault mints one share per unit — the only sane bootstrap.
    const rate = allocateRate(0n, 0n);
    assert.equal(rate, RATE_SCALE);

    const shares: [any, any] = [
      await buildTypedNote({ amount: 39_000n, privateKey: wallet.privateKey, blinding: randomKey(), type: BigInt(VAULT_ID) }),
      await buildTypedNote({ amount: 1_000n, privateKey: wallet.privateKey, blinding: randomKey(), type: BigInt(VAULT_ID) }),
    ];
    const op = await vaultOp(
      [
        { note: await typedValueNote(funded.note), leafIndex: indices[0] },
        { note: await typedValueNote(spare.note), leafIndex: indices[1] },
      ],
      shares,
      0,
      VAULT_ID,
      rate
    );

    const vaultBefore = (await getAccount(provider.connection, poolTokenVault)).amount;
    await op.send();
    heldShares = [
      { note: shares[0], leafIndex: await tree.insert(shares[0].commitment) },
      { note: shares[1], leafIndex: await tree.insert(shares[1].commitment) },
    ];

    // ★ No tokens moved.
    assert.equal(
      (await getAccount(provider.connection, poolTokenVault)).amount,
      vaultBefore,
      "an allocation moves no tokens at all"
    );

    // ★ And the amount is nowhere.
    const record = await program.account.vaultOpRecord.fetch(op.record);
    assert.equal(record.vaultId, VAULT_ID);
    assert.equal(record.inType, 0);
    assert.equal(record.outType, VAULT_ID);
    assert.equal(record.rate.toString(), rate.toString());
    assert.isTrue(record.amountDigest.some((b: number) => b !== 0), "a conversion carries its digest");
    assert.notProperty(record, "amount", "a vault operation records no amount — that is the point");

    const info = await provider.connection.getAccountInfo(op.record);
    for (const amount of [40_000n, 39_000n, 1_000n]) {
      const needle = Buffer.alloc(8);
      needle.writeBigUInt64LE(amount);
      assert.isFalse(info!.data.includes(needle), `${amount} must not appear on chain`);
    }
    assert.equal((await program.account.liquidityVault.fetch(liquidityVault)).pendingOps, 1);
  });

  it("refuses a conversion the vault doesn't offer, and a vault op from anyone but the aggregator", async () => {
    const inputs: [any, any] = [
      { note: await typedValueNote(spent.outputs[1]), leafIndex: spent.indices[1] },
      { note: await typedValueNote(await freshEmpty()), leafIndex: 0 },
    ];
    const outputs: [any, any] = [
      await buildTypedNote({ amount: 1n, privateKey: randomKey(), blinding: randomKey(), type: 0n }),
      await buildTypedNote({ amount: 738_999n, privateKey: randomKey(), blinding: randomKey(), type: 0n }),
    ];
    const op = await vaultOp(inputs, outputs, 0, 0, RATE_SCALE);
    assert.match(await refusal(op.send), /InvalidVaultConversion/);

    const stranger = await vaultOp(inputs, outputs, 0, 0, RATE_SCALE, relayer);
    assert.match(await refusal(stranger.send), /NotFederationRole/);
  });

  it("won't net an unsealed window, or mark the vault under an outstanding operation", async () => {
    assert.match(await refusal(() => window.net(40_000n, 40_000n)), /VaultWindowNotSealed/);
    assert.match(await refusal(() => window.mark()), /VaultOpsPending/);
  });

  it("★ nets a window from its intents, refuses a net that dilutes, and marks in the same transaction", async () => {
    await window.seal();

    // Sealed: nothing new may join the set being closed.
    const late = await vaultOp(
      [
        { note: await typedValueNote(spent.outputs[1]), leafIndex: spent.indices[1] },
        { note: await typedValueNote(await freshEmpty()), leafIndex: 0 },
      ],
      [
        await buildTypedNote({ amount: 1n, privateKey: randomKey(), blinding: randomKey(), type: 0n }),
        await buildTypedNote({ amount: 738_999n, privateKey: randomKey(), blinding: randomKey(), type: 0n }),
      ],
      0,
      0,
      RATE_SCALE
    );
    assert.match(await refusal(late.send), /VaultWindowSealed/);

    // Every operation must be closed before the net.
    assert.match(await refusal(() => window.net(40_000n, 40_000n)), /VaultOpsPending/);

    const operatorBefore = await provider.connection.getBalance(operator.publicKey);
    const { net, closed } = await closeAndNet();
    assert.equal(closed.length, 1);
    assert.deepEqual(
      { value: net.netValue, shares: net.netShares },
      { value: 40_000n, shares: 40_000n },
      "the federation read the window's amounts from the intent, checked against the proof's digest"
    );
    assert.isNull(await provider.connection.getAccountInfo(closed[0]), "the record is closed");
    assert.isAbove(
      await provider.connection.getBalance(operator.publicKey),
      operatorBefore,
      "and its rent went back to whoever fronted it"
    );

    assert.match(await refusal(() => window.net(40_000n, 40_001n)), /VaultNetDilutes/);

    const tx = new anchor.web3.Transaction().add(
      await program.methods
        .netVaultWindow(new anchor.BN(net.netValue.toString()), new anchor.BN(net.netShares.toString()))
        .accountsPartial({ operator: operator.publicKey, federationConfig, liquidityVault })
        .instruction(),
      await markInstruction()
    );
    await provider.sendAndConfirm(tx, [operator]);

    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.totalShares.toString(), "40000");
    assert.equal(vault.deployed.toString(), "40000", "the mark is what the vault holds, not a number anyone sent");
    assert.equal(vault.undeployed.toString(), "40000", "the window's tokens are the vault's to pull into a position");
    assert.equal(vault.window, 1);
    assert.isFalse(vault.sealed, "netting reopens the vault");
    assert.equal(vault.pendingOps, 0);
  });

  it("★ redeems at the marked price, and the books reconcile to zero", async () => {
    const rate = redeemRate(40_000n, 40_000n);
    assert.equal(rate, RATE_SCALE);
    const values: [any, any] = [
      await buildTypedNote({ amount: 35_000n, privateKey: wallet.privateKey, blinding: randomKey(), type: 0n }),
      await buildTypedNote({ amount: 5_000n, privateKey: wallet.privateKey, blinding: randomKey(), type: 0n }),
    ];
    const op = await vaultOp([heldShares[0], heldShares[1]], values, VAULT_ID, 0, rate);
    await op.send();
    await tree.insert(values[0].commitment);
    await tree.insert(values[1].commitment);

    await window.seal();
    const { net } = await closeAndNet();
    assert.deepEqual({ value: net.netValue, shares: net.netShares }, { value: -40_000n, shares: -40_000n });
    assert.match(await refusal(() => window.mark()), /VaultWindowSealed/);
    await window.net(net.netValue, net.netShares);
    const netted = await program.account.liquidityVault.fetch(liquidityVault);
    assert.isTrue(netted.sealed && netted.netted, "netted, and still sealed until the mark — the net is moved in between");
    assert.match(await refusal(() => window.net(0n, 0n)), /VaultWindowSealed/, "and never netted twice");
    await window.mark();

    const vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.isFalse(vault.sealed, "the mark reopened it");
    assert.equal(vault.totalShares.toString(), "0", "every share redeemed");
    assert.equal(vault.deployed.toString(), "0", "and every unit of value paid back");
    assert.equal(vault.window, 2);
    assert.equal(vault.undeployed.toString(), "0", "the redemption was paid out of the allocation, no token crossed");
    assert.equal(vault.owedToPool.toString(), "0");
  });

  it("★ the federation's own code runs it: the relayer checks the intent, and a boundary nets it from the chain", async () => {
    const relayerService = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      vaultOps: { operator, intentKey: federationKey.privateKey },
    });
    const boundary = () =>
      runVaultWindows({
        vaults: new VaultChain(provider.connection, program, operator, federationKey.privateKey),
        state: new FederationState(),
        windowMs: 0,
        now: Date.now,
      });

    const funded = await encryptNote(wallet.address, 25_000n, wallet.privateKey);
    const spare = await encryptNote(wallet.address, 0n, wallet.privateKey);
    const { indices } = await deposit(25_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);
    const inputs: [any, any] = [
      { note: await typedValueNote(funded.note), leafIndex: indices[0] },
      { note: await typedValueNote(spare.note), leafIndex: indices[1] },
    ];
    const vaultBefore = await program.account.liquidityVault.fetch(liquidityVault);
    const rate = allocateRate(BigInt(vaultBefore.totalShares.toString()), BigInt(vaultBefore.deployed.toString()));
    const shareNotes = async (): Promise<[any, any]> => [
      await buildTypedNote({ amount: 25_000n, privateKey: wallet.privateKey, blinding: randomKey(), type: BigInt(VAULT_ID) }),
      await buildTypedNote({ amount: 0n, privateKey: wallet.privateKey, blinding: randomKey(), type: BigInt(VAULT_ID) }),
    ];

    // ★ An intent that claims 10 of a 25,000 allocation.
    const lying = await vaultOp(inputs, await shareNotes(), 0, VAULT_ID, rate, operator, 10n);
    const lie = await refusal(() => relayerService.vaultOp(lying.request));
    assert.match(lie, /doesn't check out/);
    assert.equal((await program.account.liquidityVault.fetch(liquidityVault)).pendingOps, 0, "and nothing landed");

    // A sealed vault: the window it would join is closing.
    const shares = await shareNotes();
    const honest = await vaultOp(inputs, shares, 0, VAULT_ID, rate);
    await window.seal();
    assert.match(await refusal(() => relayerService.vaultOp(honest.request)), /being netted/);

    // The boundary the federation runs nets that empty window and reopens.
    await boundary();
    let vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.isFalse(vault.sealed);
    const windowBefore = vault.window;

    await relayerService.vaultOp(honest.request);
    await tree.insert(shares[0].commitment);
    await tree.insert(shares[1].commitment);
    assert.equal((await program.account.liquidityVault.fetch(liquidityVault)).pendingOps, 1);

    await boundary();
    vault = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(vault.window, windowBefore + 1);
    assert.equal(vault.pendingOps, 0);
    assert.equal(vault.totalShares.toString(), "25000");
    assert.equal(vault.deployed.toString(), "25000");
    assert.isNull(await provider.connection.getAccountInfo(honest.record), "the record is closed, its rent returned");
  });

  it("★ vault operations go out at a constant rate, padded with decoys the chain can't tell apart", async () => {
    const OPS_PER_WINDOW = 3;
    const relayerService = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      vaultOps: {
        operator,
        intentKey: federationKey.privateKey,
        submission: {
          vaults: [VAULT_ID],
          opsPerWindow: OPS_PER_WINDOW,
          // Driven by hand below, never by the clock.
          windowMs: 1_000_000_000,
          decoys: new VaultOpDecoys(program, operator.publicKey, rawX25519Pubkey(federationKey.publicKey)),
        },
      },
    });

    const funded = await encryptNote(wallet.address, 10_000n, wallet.privateKey);
    const spare = await encryptNote(wallet.address, 0n, wallet.privateKey);
    const { indices } = await deposit(10_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);
    const before = await program.account.liquidityVault.fetch(liquidityVault);
    const rate = allocateRate(BigInt(before.totalShares.toString()), BigInt(before.deployed.toString()));
    const minted = (10_000n * rate) / RATE_SCALE;
    const shares: [any, any] = [
      await buildTypedNote({ amount: minted, privateKey: wallet.privateKey, blinding: randomKey(), type: BigInt(VAULT_ID) }),
      await buildTypedNote({ amount: 0n, privateKey: wallet.privateKey, blinding: randomKey(), type: BigInt(VAULT_ID) }),
    ];
    const op = await vaultOp(
      [
        { note: await typedValueNote(funded.note), leafIndex: indices[0] },
        { note: await typedValueNote(spare.note), leafIndex: indices[1] },
      ],
      shares,
      0,
      VAULT_ID,
      rate
    );

    const answer = relayerService.vaultOp(op.request);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await program.account.liquidityVault.fetch(liquidityVault)).pendingOps, 0, "nothing sent yet");

    await relayerService.runSubmissionWindow();
    assert.isString(await answer, "the window carried it");
    const synced = await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID);
    const known = (tree as any).layers[0].length as number;
    assert.equal(synced.leaves.length, known + 2 * OPS_PER_WINDOW, "two outputs per operation, users' and decoys' alike");
    for (const leaf of synced.leaves.slice(known)) await tree.insert(leaf.commitment);

    const records = (await program.account.vaultOpRecord.all()).filter((r) => r.account.vaultId === VAULT_ID);
    assert.lengthOf(records, OPS_PER_WINDOW, "one user's and two decoys, indistinguishable by count");
    const sizes = await Promise.all(records.map(async (r) => (await provider.connection.getAccountInfo(r.publicKey))!.data.length));
    assert.lengthOf(new Set(sizes), 1, "every record is the same size");
    for (const r of records) {
      assert.isTrue(r.account.amountDigest.some((b: number) => b !== 0), "every one carries a digest");
      assert.isTrue(r.account.payer.equals(operator.publicKey), "every one was relayed by the operator");
    }

    // ★ And the net is the user's alone: every decoy's intent opens, to zero.
    await runVaultWindows({
      vaults: new VaultChain(provider.connection, program, operator, federationKey.privateKey),
      state: new FederationState(),
      windowMs: 0,
      now: Date.now,
    });
    const after = await program.account.liquidityVault.fetch(liquidityVault);
    assert.equal(after.pendingOps, 0);
    assert.equal(
      (BigInt(after.totalShares.toString()) - BigInt(before.totalShares.toString())).toString(),
      minted.toString(),
      "the decoys minted nothing"
    );
    assert.equal(
      (BigInt(after.deployed.toString()) - BigInt(before.deployed.toString())).toString(),
      "10000",
      "and the only value in the window is the user's"
    );
  });

  it("★ the app's own allocation and redemption: worker → relayer → boundary, and the shares found again from the seed", async () => {
    const { perform } = await import("../app/src/pool/work");
    const { deriveNoteSeed } = await import("../scripts/note_derivation");
    const { JOIN_SPLIT_ARTIFACT_FILES } = await import("../scripts/join_split");
    const { vaultRate } = await import("../app/src/api/chain");
    const noCircuit = async (): Promise<never> => {
      throw new Error("this job should not need the circuit");
    };

    const signature = new Uint8Array(randomBytes(64));
    await perform({ kind: "open", signature }, noCircuit);
    const appWallet = await deriveNoteAddress(deriveNoteSeed(signature));
    const funded = await encryptNote(appWallet.address, 30_000n);
    const spare = await encryptNote(appWallet.address, 0n);
    const { indices } = await deposit(30_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);

    const config = await program.account.solFederationConfig.fetch(federationConfig);
    const relayerApi = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      vaultOps: { operator, intentKey: federationKey.privateKey },
    });
    const boundary = () =>
      runVaultWindows({
        vaults: new VaultChain(provider.connection, program, operator, federationKey.privateKey),
        state: new FederationState(),
        windowMs: 0,
        now: Date.now,
      });
    const snapshot = async () => {
      const synced = await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID);
      return {
        leaves: synced.leaves.map((leaf) => leaf.commitment.toString(16).padStart(64, "0")),
        notes: synced.leaves.map((leaf) => leaf.noteCiphertext.toString("hex")),
        nullifiers: synced.leaves.map((leaf) => leaf.nullifier),
      };
    };
    const scan = async () => {
      const view = await snapshot();
      return ((await perform(
        { kind: "asset-scan", ...view, programId: program.programId.toBase58(), vaultIds: [VAULT_ID] },
        noCircuit
      )) as any).notes as { leafIndex: number; amount: string; spent: boolean; type: number }[];
    };
    const vaultView = async () => {
      const v = await program.account.liquidityVault.fetch(liquidityVault);
      return { totalShares: BigInt(v.totalShares.toString()), deployed: BigInt(v.deployed.toString()) };
    };

    let view = await snapshot();
    const allocated = (await perform(
      {
        kind: "vault-op-prove",
        leaves: view.leaves,
        notes: view.notes,
        spend: [indices[0]],
        vaultId: VAULT_ID,
        direction: "allocate",
        rate: vaultRate(await vaultView(), "allocate").toString(),
        signer: operator.publicKey.toBase58(),
        compliancePublicKey: Uint8Array.from(config.complianceViewingPubkey),
        artifacts: JOIN_SPLIT_ARTIFACT_FILES,
      },
      noCircuit
    )) as any;
    assert.equal(allocated.sumIn, "30000");
    await relayerApi.vaultOp(allocated.request);
    for (const c of allocated.request.commitments) await tree.insert(BigInt("0x" + Buffer.from(c).toString("hex")));
    const sharesBefore = (await vaultView()).totalShares;
    await boundary();
    assert.equal(((await vaultView()).totalShares - sharesBefore).toString(), allocated.sumOut, "the window netted what the app proved");

    let mine = await scan();
    assert.isTrue(mine.find((n) => n.leafIndex === indices[0])!.spent, "the allocated note is spent");
    const shareNote = mine.find((n) => n.type === VAULT_ID && !n.spent && n.amount === allocated.sumOut);
    assert.exists(shareNote, "the shares are this wallet's, found by scanning");

    const setFees = (withdraw: number) =>
      program.methods
        .setVaultFees(withdraw, 950, authority.publicKey)
        .accounts({ authority: authority.publicKey, federationConfig, liquidityVault } as any)
        .signers([authority])
        .rpc();
    await setFees(16);
    view = await snapshot();
    // ★ A proof at the old, fee-free rate is one the program won't take.
    const feeFree = (await perform(
      {
        kind: "vault-op-prove",
        leaves: view.leaves,
        notes: view.notes,
        spend: [shareNote!.leafIndex],
        vaultId: VAULT_ID,
        direction: "redeem",
        rate: vaultRate(await vaultView(), "redeem").toString(),
        signer: operator.publicKey.toBase58(),
        compliancePublicKey: Uint8Array.from(config.complianceViewingPubkey),
        artifacts: JOIN_SPLIT_ARTIFACT_FILES,
      },
      noCircuit
    )) as any;
    assert.match(await refusal(() => relayerApi.vaultOp(feeFree.request)), /rate|409|400/i, "the fee can't be skipped");
    const withFee = { ...(await vaultView()), withdrawFeeBps: 16 };
    const redeemed = (await perform(
      {
        kind: "vault-op-prove",
        leaves: view.leaves,
        notes: view.notes,
        spend: [shareNote!.leafIndex],
        vaultId: VAULT_ID,
        direction: "redeem",
        rate: vaultRate(withFee, "redeem").toString(),
        signer: operator.publicKey.toBase58(),
        compliancePublicKey: Uint8Array.from(config.complianceViewingPubkey),
        artifacts: JOIN_SPLIT_ARTIFACT_FILES,
      },
      noCircuit
    )) as any;
    await relayerApi.vaultOp(redeemed.request);
    for (const c of redeemed.request.commitments) await tree.insert(BigInt("0x" + Buffer.from(c).toString("hex")));
    await boundary();

    mine = await scan();
    assert.isTrue(mine.find((n) => n.leafIndex === shareNote!.leafIndex)!.spent, "the shares are spent");
    const back = mine.find((n) => n.type === 0 && !n.spent && n.amount === redeemed.sumOut);
    assert.exists(back, "and the value came back as a note this wallet can spend");
    assert.equal(redeemed.sumOut, String((30_000n * 9_984n) / 10_000n), "★ what went in, less the 0.16% fee");
    await setFees(0);
    // A value note offered for a redemption doesn't open as a share.
    view = await snapshot();
    const wrong = await refusal(() =>
      perform(
        {
          kind: "vault-op-prove",
          leaves: view.leaves,
          notes: view.notes,
          spend: [back!.leafIndex],
          vaultId: VAULT_ID,
          direction: "redeem",
          rate: vaultRate({ totalShares: 1n, deployed: 1n }, "redeem").toString(),
          signer: operator.publicKey.toBase58(),
          compliancePublicKey: Uint8Array.from(config.complianceViewingPubkey),
          artifacts: JOIN_SPLIT_ARTIFACT_FILES,
        },
        noCircuit
      )
    );
    assert.match(wrong, /not a share note/);
  });

  it("★ part of a note: the shares split in two, the rest sent straight back, and the window nets to only the part", async () => {
    const { perform } = await import("../app/src/pool/work");
    const { deriveNoteSeed } = await import("../scripts/note_derivation");
    const { JOIN_SPLIT_ARTIFACT_FILES } = await import("../scripts/join_split");
    const { vaultRate } = await import("../app/src/api/chain");
    const { convertAt } = await import("../app/src/pool/vault_plan");
    const noCircuit = async (): Promise<never> => {
      throw new Error("this job should not need the circuit");
    };

    const signature = new Uint8Array(randomBytes(64));
    await perform({ kind: "open", signature }, noCircuit);
    const appWallet = await deriveNoteAddress(deriveNoteSeed(signature));
    const funded = await encryptNote(appWallet.address, 40_000n);
    const spare = await encryptNote(appWallet.address, 0n);
    const { indices } = await deposit(40_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);

    const config = await program.account.solFederationConfig.fetch(federationConfig);
    const relayerApi = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      vaultOps: { operator, intentKey: federationKey.privateKey },
    });
    const snapshot = async () => {
      const synced = await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID);
      return {
        leaves: synced.leaves.map((leaf) => leaf.commitment.toString(16).padStart(64, "0")),
        notes: synced.leaves.map((leaf) => leaf.noteCiphertext.toString("hex")),
      };
    };
    const scan = async () =>
      ((await perform(
        { kind: "asset-scan", ...(await snapshot()), nullifiers: [], programId: program.programId.toBase58(), vaultIds: [VAULT_ID] },
        noCircuit
      )) as any).notes as { leafIndex: number; amount: string; type: number }[];
    const vaultView = async () => {
      const v = await program.account.liquidityVault.fetch(liquidityVault);
      return { totalShares: BigInt(v.totalShares.toString()), deployed: BigInt(v.deployed.toString()) };
    };
    const prove = async (spend: number[], direction: "allocate" | "redeem", split?: bigint) => {
      const view = await snapshot();
      return (await perform(
        {
          kind: "vault-op-prove",
          leaves: view.leaves,
          notes: view.notes,
          spend,
          vaultId: VAULT_ID,
          direction,
          rate: vaultRate(await vaultView(), direction).toString(),
          ...(split === undefined ? {} : { split: split.toString() }),
          signer: operator.publicKey.toBase58(),
          compliancePublicKey: Uint8Array.from(config.complianceViewingPubkey),
          artifacts: JOIN_SPLIT_ARTIFACT_FILES,
        },
        noCircuit
      )) as any;
    };
    const before = await vaultView();

    const kept = convertAt(10_000n, vaultRate(before, "allocate"));
    const allocated = await prove([indices[0]], "allocate", kept);
    const rest = BigInt(allocated.sumOut) - kept;
    assert.isTrue(rest > 0n);
    await relayerApi.vaultOp(allocated.request);
    for (const c of allocated.request.commitments) await tree.insert(BigInt("0x" + Buffer.from(c).toString("hex")));

    const restNote = (await scan()).find((n) => n.type === VAULT_ID && BigInt(n.amount) === rest);
    assert.exists(restNote, "the remainder is a share note this wallet can find");
    const returned = await prove([restNote!.leafIndex], "redeem");
    await relayerApi.vaultOp(returned.request);
    for (const c of returned.request.commitments) await tree.insert(BigInt("0x" + Buffer.from(c).toString("hex")));

    await runVaultWindows({
      vaults: new VaultChain(provider.connection, program, operator, federationKey.privateKey),
      state: new FederationState(),
      windowMs: 0,
      now: Date.now,
    });
    const after = await vaultView();
    assert.equal((after.totalShares - before.totalShares).toString(), kept.toString(), "only the part's shares were minted, net");
    const netValue = after.deployed - before.deployed;
    assert.isTrue(netValue >= 9_998n && netValue <= 10_000n, `the market saw only the part (${netValue}), give or take the floors`);

    const mine = await scan();
    assert.exists(mine.find((n) => n.type === VAULT_ID && BigInt(n.amount) === kept), "the part is held as shares");
    const back = mine.find((n) => n.type === 0 && n.amount === returned.sumOut);
    assert.exists(back, "and the rest is back in the balance");
    assert.isTrue(BigInt(returned.sumOut) >= 29_998n, `the rest came back whole but for the floors (${returned.sumOut})`);
  });

  async function typedValueNote(note: BuiltNote) {
    return buildTypedNote({ amount: note.amount, privateKey: note.privateKey, blinding: note.blinding, type: 0n });
  }

  const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });

  let federationAta: PublicKey;
  const operatorAta = async () =>
    (federationAta ??= (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, operator.publicKey)).address);

  const settle = async (
    records: PublicKey[],
    payers: PublicKey[],
    recipients: PublicKey[],
    openings: PayoutOpening[],
    options: { signer?: Keypair; operatorToken?: PublicKey } = {}
  ) => {
    const signer = options.signer ?? operator;
    return program.methods
      .settleJoinSplitBatch(ASSET_ID, records.length, openings.map(openingArg))
      .accountsPartial({
        operator: signer.publicKey,
        federationConfig,
        splPoolAsset,
        mint,
        poolTokenVault,
        operatorToken: options.operatorToken ?? (await operatorAta()),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([...records, ...payers, ...recipients].map(writable))
      .signers([signer])
      .rpc();
  };

  const selfSettle = async (record: PublicKey, recipientToken: PublicKey, opening: PayoutOpening, caller = payer) =>
    program.methods
      .selfSettleJoinSplit(ASSET_ID, openingArg(opening))
      .accountsPartial({
        caller: caller.publicKey,
        federationConfig,
        splPoolAsset,
        mint,
        poolTokenVault,
        joinSplitOpRecord: record,
        payer: relayer.publicKey,
        recipientToken,
        operatorToken: await operatorAta(),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([caller])
      .rpc();

  let recipientAta: PublicKey;
  let opRecord: PublicKey;

  it("★ refuses an opening the operation didn't commit to: the operator can't change the amount", async () => {
    opRecord = joinSplitOpRecordPda(program.programId, spent.proof.nullifiers[0]);
    recipientAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, withdrawalWallet.publicKey)).address;

    const error = await refusal(() =>
      settle([opRecord], [relayer.publicKey], [recipientAta], [{ ...spent.opening, amount: spent.opening.amount + 1n }])
    );
    assert.match(error, /PayoutCommitmentMismatch/, `unexpected error: ${error}`);
    const skipped = await refusal(() =>
      settle([opRecord], [relayer.publicKey], [recipientAta], [{ ...spent.opening, recipient: NO_RECIPIENT, amount: 0n }])
    );
    assert.match(skipped, /PayoutCommitmentMismatch/, "nor keep the withdrawal for itself");
  });

  it("★ refuses to pay any wallet but the committed one: the operator can't redirect a withdrawal", async () => {
    const elsewhere = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, Keypair.generate().publicKey)).address;
    const error = await refusal(() => settle([opRecord], [relayer.publicKey], [elsewhere], [spent.opening]));
    assert.match(error, /RecipientOwnerMismatch/, `unexpected error: ${error}`);
    const toVault = await refusal(() => settle([opRecord], [relayer.publicKey], [poolTokenVault], [spent.opening]));
    assert.match(toVault, /RecipientOwnerMismatch|SettlementBatchInvalid/, `unexpected error: ${toVault}`);
  });

  it("sends the operator's share only to the operator's own token account", async () => {
    const error = await refusal(() =>
      settle([opRecord], [relayer.publicKey], [recipientAta], [spent.opening], { operatorToken: recipientAta })
    );
    assert.match(error, /OperatorAccountInvalid/, `unexpected error: ${error}`);
  });

  it("refuses to return an operation's rent to anyone but the relayer that paid it", async () => {
    const error = await refusal(() => settle([opRecord], [operator.publicKey], [recipientAta], [spent.opening]));
    assert.match(error, /SettlementPayerMismatch/, `unexpected error: ${error}`);
  });

  it("refuses a settlement from anyone but the operator", async () => {
    const error = await refusal(() =>
      settle([opRecord], [relayer.publicKey], [recipientAta], [spent.opening], { signer: relayer })
    );
    assert.match(error, /NotFederationRole|ConstraintAddress/, `unexpected error: ${error}`);
  });

  it("pays exactly the committed amount, the rest to the operator, and returns the relayer's rent", async () => {
    const vaultBefore = (await getAccount(provider.connection, poolTokenVault)).amount;
    const operatorBefore = (await getAccount(provider.connection, await operatorAta())).amount;
    const relayerBefore = await provider.connection.getBalance(relayer.publicKey);
    const rent = (await provider.connection.getAccountInfo(opRecord))!.lamports;

    await settle([opRecord], [relayer.publicKey], [recipientAta], [spent.opening]);

    const vaultAfter = (await getAccount(provider.connection, poolTokenVault)).amount;
    assert.equal((vaultBefore - vaultAfter).toString(), "11000", "the vault paid exactly what was owed");
    assert.equal((await getAccount(provider.connection, recipientAta)).amount.toString(), "10000", "the wallet got what it committed to");
    assert.equal(
      ((await getAccount(provider.connection, await operatorAta())).amount - operatorBefore).toString(),
      "1000",
      "and the relayer's fee went to the operator"
    );

    // The record is gone, which is what stops a second settlement — there is no `settled` flag to check.
    assert.isNull(await provider.connection.getAccountInfo(opRecord), "the operation record is closed");
    const relayerAfter = await provider.connection.getBalance(relayer.publicKey);
    assert.equal(relayerAfter - relayerBefore, rent, "the relayer got its rent back, to the lamport");
  });

  it("can't settle the same operation twice", async () => {
    const error = await refusal(() => settle([opRecord], [relayer.publicKey], [recipientAta], [spent.opening]));
    assert.notEqual(error, "not refused");
  });

  it("★ the planner's batch is one the program accepts, to the zat", async () => {
    const owner = Keypair.generate().publicKey;
    const recipient = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, owner)).address;

    // Spend the change note: 739_000 in, 734_000 kept, 5_000 out of which 1_000 is the relayer's.
    const outputs: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 400_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 334_000n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const inputs = await changeAndEmpty();
    const { proof, opening } = await spend(inputs, outputs, 5_000n, { fee: 1_000n, payout: { recipient: owner, amount: 4_000n } });
    const opRecordKey = joinSplitOpRecordPda(program.programId, proof.nullifiers[0]);

    const onChain = await program.account.joinSplitOpRecord.fetch(opRecordKey);
    const unsettled: UnsettledJoinSplitOp = {
      id: opRecordKey.toBase58(),
      assetId: onChain.assetId,
      owed: BigInt(onChain.owed.toString()),
      feeZat: BigInt(onChain.fee.toString()),
      createdAt: Number(onChain.createdAt),
      action: "WithdrawToSolana",
      recipient: owner.toBase58(),
      payoutCommitment: Buffer.from(onChain.payoutCommitment),
      payoutSalt: opening.salt,
      payoutAmount: opening.amount,
    };

    const plan = planJoinSplitSettlement([unsettled]);
    assert.lengthOf(plan.needsReview, 0);
    const batch = plan.batches[0];
    assert.equal(batch.totalZat + batch.operatorZat, unsettled.owed, "the plan accounts for every zat");

    const before = {
      recipient: (await getAccount(provider.connection, recipient)).amount,
      federation: (await getAccount(provider.connection, await operatorAta())).amount,
    };
    await settle(batch.opIds.map((id) => new PublicKey(id)), [relayer.publicKey], [recipient], batch.openings);

    assert.equal(
      ((await getAccount(provider.connection, recipient)).amount - before.recipient).toString(),
      "4000",
      "the recipient got what it was owed, less the relayer's fee"
    );
    assert.equal(
      ((await getAccount(provider.connection, await operatorAta())).amount - before.federation).toString(),
      "1000",
      "and the fee went to the federation's own account, as one lump"
    );
    assert.isNull(await provider.connection.getAccountInfo(opRecordKey), "the operation is closed");
  });

  it("★ counts the outflow limit once, at the operation, not again at settlement", async () => {
    const DEPOSITED = [DEPOSIT, 50_000n, 40_000n, 80_000n, 50_000n, 120_000n, 37_000n, 40_000n, 25_000n, 10_000n, 30_000n, 40_000n];
    const SPENT = [11_000n, 5_000n, 3_000n, RELAYER_FEE + 4_000n]; // main, planner, relayer, app end-to-end
    const SETTLED = [11_000n, 5_000n]; // the other two are still waiting for a batch
    const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);

    const asset = await program.account.splPoolAsset.fetch(splPoolAsset);
    assert.equal(
      asset.limits.windowOutflow.toString(),
      sum(SPENT).toString(),
      "every spend counted exactly once"
    );
    assert.equal(
      asset.limits.outstanding.toString(),
      (sum(DEPOSITED) - sum(SPENT)).toString(),
      "what the vault still owes to unspent notes"
    );

    // The vault holds what it owes to notes PLUS what it owes to operations that have not settled yet.
    const unsettled = (await program.account.joinSplitOpRecord.all())
      .filter((op) => op.account.assetId === ASSET_ID)
      .reduce((total, op) => total + BigInt(op.account.owed.toString()), 0n);
    assert.equal(unsettled, sum(SPENT) - sum(SETTLED), "one operation is still waiting for its batch");
    assert.equal(
      (await getAccount(provider.connection, poolTokenVault)).amount,
      BigInt(asset.limits.outstanding.toString()) + unsettled,
      "the vault holds exactly what it owes to notes plus what it owes to unsettled operations"
    );
  });

  /// A note of `value` deposited just now, and an empty slot beside it.
  async function freshInputs(value: bigint): Promise<[any, any]> {
    tree = (await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID)).tree;
    const note = await buildNote({ amount: value, privateKey: randomKey(), blinding: randomKey() });
    const zero = await buildNote({ amount: 0n, privateKey: randomKey(), blinding: randomKey() });
    const { indices } = await deposit(value, [note, zero], [dummyNoteCiphertext(), dummyNoteCiphertext()]);
    return [{ note, leafIndex: indices[0] }, { note: await freshEmpty(), leafIndex: 0 }];
  }

  it("★ a withdrawal the operator never settles, its owner settles: to the committed wallet, exactly", async () => {
    const owner = Keypair.generate();
    const ownerAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, owner.publicKey)).address;
    const inputs = await freshInputs(10_000n);
    const outputs: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 5_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 0n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    const { proof, opening } = await spend(inputs, outputs, 5_000n, { fee: 1_000n, payout: { recipient: owner.publicKey, amount: 4_000n } });
    const record = joinSplitOpRecordPda(program.programId, proof.nullifiers[0]);

    assert.match(await refusal(() => selfSettle(record, ownerAta, opening)), /SelfSettleTooEarly/);
    await new Promise((resolve) => setTimeout(resolve, (TEST_SELF_SETTLE_DELAY_SECS + 2) * 1000));

    const stranger = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, payer.publicKey)).address;
    assert.match(
      await refusal(() => selfSettle(record, stranger, { ...opening, recipient: payer.publicKey })),
      /PayoutCommitmentMismatch/,
      "a stranger can't name itself"
    );
    assert.match(
      await refusal(() => selfSettle(record, ownerAta, { ...opening, salt: randomBytes(16) })),
      /PayoutCommitmentMismatch/,
      "nor settle it without the owner's salt"
    );
    assert.match(
      await refusal(() => selfSettle(record, stranger, opening)),
      /RecipientOwnerMismatch/,
      "nor send the committed amount to its own account"
    );

    const operatorBefore = (await getAccount(provider.connection, await operatorAta())).amount;
    const relayerBefore = await provider.connection.getBalance(relayer.publicKey);
    const rent = (await provider.connection.getAccountInfo(record))!.lamports;
    await fund(owner.publicKey, 1);
    await selfSettle(record, ownerAta, opening, owner);

    assert.equal((await getAccount(provider.connection, ownerAta)).amount.toString(), "4000");
    assert.equal(((await getAccount(provider.connection, await operatorAta())).amount - operatorBefore).toString(), "1000");
    assert.equal((await provider.connection.getBalance(relayer.publicKey)) - relayerBefore, rent, "the relayer still gets its rent");
    assert.isNull(await provider.connection.getAccountInfo(record));
  });

  it("★ refuses a withdrawal that commits to more than it owes after fees, whoever settles it", async () => {
    const owner = Keypair.generate();
    const ownerAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, owner.publicKey)).address;
    const inputs = await freshInputs(10_000n);
    const outputs: [BuiltNote, BuiltNote] = [
      await buildNote({ amount: 5_000n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 0n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    // 5_000 out with a 1_000 relayer fee leaves 4_000 to pay; this commits to all 5_000.
    const { proof, opening } = await spend(inputs, outputs, 5_000n, { fee: 1_000n, payout: { recipient: owner.publicKey, amount: 5_000n } });
    const record = joinSplitOpRecordPda(program.programId, proof.nullifiers[0]);
    assert.match(await refusal(() => settle([record], [relayer.publicKey], [ownerAta], [opening])), /PayoutExceedsOwed/);
    await new Promise((resolve) => setTimeout(resolve, (TEST_SELF_SETTLE_DELAY_SECS + 2) * 1000));
    assert.match(await refusal(() => selfSettle(record, ownerAta, opening)), /PayoutExceedsOwed/);
  });

  it("★ the real clients end to end: the federation settles one withdrawal; its owner finds and settles another from its key alone", async () => {
    const { buildJoinSplitRequest } = await import("../scripts/join_split_request");
    const { findStuckWithdrawals, selfSettleWithdrawal } = await import("../scripts/self_settle");
    const { OpAction } = await import("../federation/op_payload");
    const relayerApi = Relayer.create({ connection: provider.connection, wallet: relayer, minFee: () => RELAYER_FEE });
    const actions = AnchorSolanaActions.create({
      connection: provider.connection,
      wallet: operator,
      complianceKeyRaw: rawX25519Private(federationKey.privateKey),
      zecMint: mint,
      usdcMint: mint,
      swapSlippageBps: 50,
    });
    const compliancePublicKey = rawX25519Pubkey(federationKey.publicKey);

    const withdraw = async (owner: PublicKey) => {
      tree = (await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID)).tree;
      const funded = await encryptNote(wallet.address, 5_000n, wallet.privateKey);
      const { indices } = await deposit(5_000n, [funded.note, (await encryptNote(wallet.address, 0n, wallet.privateKey)).note], [
        funded.ciphertext,
        dummyNoteCiphertext(),
      ]);
      const body = await buildJoinSplitRequest(
        { assetId: ASSET_ID, inputs: [{ note: funded.note, leafIndex: indices[0] }], tree },
        {
          viewing: wallet,
          intent: { action: OpAction.WithdrawToSolana, recipient: owner.toBase58() },
          compliancePublicKey,
          relayer: relayer.publicKey,
          fee: RELAYER_FEE,
          owed: 5_000n,
          payoutAmount: 4_000n,
        }
      );
      await relayerApi.joinSplit(body);
      return { leafIndex: indices[0], nullifier: Buffer.from(body.nullifiers[0]).toString("hex") };
    };

    // The federation's own read of the chain, its plan, and its settlement transaction.
    const paidOwner = Keypair.generate().publicKey;
    const paid = await withdraw(paidOwner);
    const paidRecord = joinSplitOpRecordPda(program.programId, [...Buffer.from(paid.nullifier, "hex")]).toBase58();
    const ops = (await actions.unsettledJoinSplitOps()).filter((op) => op.id === paidRecord);
    const plan = planJoinSplitSettlement(ops);
    assert.lengthOf(plan.needsReview, 0, "the federation opens the commitment from its key");
    await actions.settleJoinSplitBatch(plan.batches[0]);
    const paidAta = getAssociatedTokenAddressSync(mint, paidOwner);
    assert.equal((await getAccount(provider.connection, paidAta)).amount.toString(), "4000");

    // The owner's own recovery: nothing kept but the key.
    const owner = Keypair.generate().publicKey;
    const stuckLeaf = await withdraw(owner);
    const find = () =>
      findStuckWithdrawals({ program, viewing: wallet, compliancePublicKey, assetId: ASSET_ID, spentLeaves: [paid, stuckLeaf] });
    const [stuck, ...more] = await find();
    assert.lengthOf(more, 0, "the settled one is gone");
    assert.isTrue(stuck.opening.recipient.equals(owner));
    assert.equal(stuck.opening.amount, 4_000n);
    assert.isEmpty(
      await findStuckWithdrawals({ program, viewing: stranger, compliancePublicKey, assetId: ASSET_ID, spentLeaves: [stuckLeaf] }),
      "a stranger's key opens nothing"
    );

    const caller = Keypair.generate();
    await fund(caller.publicKey, 1);
    assert.match(await refusal(() => selfSettleWithdrawal(program, caller, stuck)), /SelfSettleTooEarly/);
    await new Promise((resolve) => setTimeout(resolve, (TEST_SELF_SETTLE_DELAY_SECS + 2) * 1000));
    await selfSettleWithdrawal(program, caller, stuck);
    assert.equal((await getAccount(provider.connection, getAssociatedTokenAddressSync(mint, owner))).amount.toString(), "4000");
    assert.isEmpty(await find());
  });

  it("★ an asset window is filled with the relayer's cover: exits in everything the chain shows", async () => {
    const { AssetDecoys } = await import("../federation/asset_decoys");
    const { buildJoinSplitRequest } = await import("../scripts/join_split_request");
    const { OpAction, decodeJoinSplitPayload } = await import("../federation/op_payload");
    const OPS_PER_WINDOW = 3;
    const SIZES = [1_000n, 5_000n];

    // The relayer's own tokens buy its float, as they would in production.
    const relayerAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, relayer.publicKey)).address;
    await mintTo(provider.connection, payer, mint, relayerAta, payer, 100_000);
    const cover = new AssetDecoys({
      connection: provider.connection,
      program,
      wallet: relayer,
      leaves: new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }),
      assets: [{ assetId: ASSET_ID, sizes: SIZES, coverPerHour: 10n ** 12n }],
      fee: () => RELAYER_FEE,
      windowMs: 1_000_000_000,
    });
    assert.equal(await cover.maintain(ASSET_ID, { notes: OPS_PER_WINDOW, noteValue: 20_000n }), OPS_PER_WINDOW);
    let float = await cover.floatStatus(ASSET_ID);
    for (let tries = 0; float.notes < OPS_PER_WINDOW && tries < 30; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      float = await cover.floatStatus(ASSET_ID);
    }
    assert.deepEqual(float, { notes: OPS_PER_WINDOW, value: 60_000n });

    // The local mirror catches up with the float's deposits.
    const catchUp = async () => {
      const synced = await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID);
      const known = (tree as any).layers[0].length as number;
      for (const leaf of synced.leaves.slice(known)) await tree.insert(leaf.commitment);
    };
    await catchUp();

    // A user's exit at a common size, built the way the app builds it.
    const funded = await encryptNote(wallet.address, 20_000n, wallet.privateKey);
    const spare = await encryptNote(wallet.address, 0n, wallet.privateKey);
    const { indices } = await deposit(20_000n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);
    const userOwed = SIZES[1] + RELAYER_FEE;
    const body = await buildJoinSplitRequest(
      { assetId: ASSET_ID, inputs: [{ note: funded.note, leafIndex: indices[0] }], tree },
      {
        viewing: wallet,
        intent: { action: OpAction.ExitToZcash, zcashAddress: "u1exit" },
        compliancePublicKey: rawX25519Pubkey(federationKey.publicKey),
        relayer: relayer.publicKey,
        fee: RELAYER_FEE,
        owed: userOwed,
      }
    );

    const relayerService = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      minFee: () => RELAYER_FEE,
      submission: { assets: [ASSET_ID], opsPerWindow: OPS_PER_WINDOW, windowMs: 1_000_000_000, assetDecoys: cover },
    });
    const before = new Set((await program.account.joinSplitOpRecord.all()).map((r) => r.publicKey.toBase58()));
    const answer = relayerService.joinSplit(body);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await program.account.joinSplitOpRecord.all()).length, before.size, "the exit waits for its window");

    await relayerService.runSubmissionWindow();
    assert.isString(await answer, "the window carried it");
    await catchUp();

    const records = (await program.account.joinSplitOpRecord.all()).filter((r) => !before.has(r.publicKey.toBase58()));
    assert.lengthOf(records, OPS_PER_WINDOW, "the user's and two covers");
    for (const r of records) {
      assert.include(SIZES.map((size) => (size + RELAYER_FEE).toString()), r.account.owed.toString());
      assert.equal(r.account.fee.toString(), RELAYER_FEE.toString());
      assert.isTrue(r.account.payer.equals(relayer.publicKey));
    }
    const sizes = await Promise.all(records.map(async (r) => (await provider.connection.getAccountInfo(r.publicKey))!.data.length));
    assert.lengthOf(new Set(sizes), 1, "every record is the same size");

    // ★ Only the federation's key says which was real.
    const intents = records.map((r) =>
      decodeJoinSplitPayload(
        decryptComplianceEnvelope(federationKey.privateKey, {
          ephemeralPubkey: Buffer.from(r.account.ephemeralPubkey),
          iv: Buffer.from(r.account.iv),
          ciphertext: Buffer.from(r.account.ciphertext),
          tag: Buffer.from(r.account.tag),
        })
      )
    );
    assert.sameMembers(intents.map((intent) => intent.action), [OpAction.ExitToZcash, OpAction.Cover, OpAction.Cover]);

    // None pays a wallet: the whole lump is the operator's, each opened with the salt only the federation can derive.
    const own = await operatorAta();
    const salt = (r: (typeof records)[number]) =>
      payoutSalt(complianceSharedSecret(federationKey.privateKey, Buffer.from(r.account.ephemeralPubkey)), Buffer.from(r.account.ephemeralPubkey));
    await settle(
      records.map((r) => r.publicKey),
      records.map(() => relayer.publicKey),
      records.map(() => own),
      records.map((r) => ({ recipient: NO_RECIPIENT, amount: 0n, salt: salt(r) }))
    );
    assert.lengthOf((await program.account.joinSplitOpRecord.all()).filter((r) => !before.has(r.publicKey.toBase58())), 0);
  });

  it("★ a lone allocation's amount never reaches the chain: the relayer rounds the window's net", async () => {
    const { VaultCover } = await import("../federation/vault_cover");
    const { closeWindow } = await import("../federation/vault_boundary");
    const { buildVaultOpRequest } = await import("../scripts/vault_op_request");
    const STEP = 10_000n;

    const relayerAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, relayer.publicKey)).address;
    await mintTo(provider.connection, payer, mint, relayerAta, payer, 100_000);
    const indexer = () => new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 });
    const cover = new VaultCover({
      program,
      wallet: relayer,
      operator: operator.publicKey,
      compliancePublicKey: rawX25519Pubkey(federationKey.publicKey),
      leaves: { assetLeaves: (id, from) => indexer().assetLeaves(id, from) },
      vaults: [{ vaultId: VAULT_ID, assetId: ASSET_ID, step: STEP }],
    });
    assert.equal(await cover.maintain(ASSET_ID, { minValue: 60_000n, noteValue: 40_000n }), 2);

    const relayerService = Relayer.create({
      connection: provider.connection,
      wallet: relayer,
      vaultOps: {
        operator,
        intentKey: federationKey.privateKey,
        submission: {
          vaults: [VAULT_ID],
          opsPerWindow: 2,
          windowMs: 2_000,
          decoys: new VaultOpDecoys(program, operator.publicKey, rawX25519Pubkey(federationKey.publicKey)),
        },
      },
    });
    relayerService.startSubmitting();
    const chain = new VaultChain(provider.connection, program, operator, federationKey.privateKey);
    try {
      // A lone user allocates 2,500 — built the way the app builds it.
      const synced = await syncAssetTree(indexer(), ASSET_ID);
      const known = (tree as any).layers[0].length as number;
      for (const leaf of synced.leaves.slice(known)) await tree.insert(leaf.commitment);
      const funded = await encryptNote(wallet.address, 2_500n, wallet.privateKey);
      const spare = await encryptNote(wallet.address, 0n, wallet.privateKey);
      const { indices } = await deposit(2_500n, [funded.note, spare.note], [funded.ciphertext, spare.ciphertext]);
      const totals = await chain.vaultTotals(VAULT_ID);
      const { request } = await buildVaultOpRequest({
        vaultId: VAULT_ID,
        direction: "allocate",
        inputs: [{ note: funded.note, leafIndex: indices[0] }],
        tree,
        rate: allocateRate(totals.totalShares, totals.deployed),
        viewing: wallet,
        compliancePublicKey: rawX25519Pubkey(federationKey.publicKey),
        signer: operator.publicKey,
      });
      await relayerService.vaultOp(request);

      // The relayer closes the window: its rounding, then the seal.
      await closeWindow(
        { relayer: relayerService, chain, cover, windowMs: 0, now: Date.now, log: (m) => console.log(`      ${m}`) },
        VAULT_ID
      );
      assert.isTrue((await program.account.liquidityVault.fetch(liquidityVault)).sealed, "the relayer sealed it");
      const { netWindow } = await import("../federation/vault_netting");
      const open = await chain.openVaultOps(VAULT_ID);
      const published = (await netWindow(VAULT_ID, await chain.vaultTotals(VAULT_ID), open.map((o) => o.op!))).netValue;

      // The federation nets, moves and marks what the relayer sealed.
      await runVaultWindows({ vaults: chain, state: new FederationState(), windowMs: 0, now: Date.now, relayerSeals: true });
      const after = await program.account.liquidityVault.fetch(liquidityVault);
      assert.isFalse(after.sealed);

      assert.equal(after.pendingOps, 0, "every operation in the window, the relayer's included, netted");
      const offGrid = ((published % STEP) + STEP) % STEP;
      assert.isTrue(offGrid <= 2n || offGrid >= STEP - 2n, `the published net ${published} sits on the ${STEP} grid`);
      assert.notEqual(published, 2_500n);
      // The relayer's first window also buys its own shares, two whole steps.
      const carried = cover.carried(VAULT_ID);
      assert.isBelow(Number(carried < 0n ? -carried : carried), Number(STEP), "the part the chain didn't show is carried, under a step");
      console.log(`      user allocated 2500; chain shows ${published}; carried ${carried}`);
    } finally {
      relayerService.stopSubmitting();
    }
  });

  // Last, so the leaves it adds don't move any count the tests above assert.
  it("refuses a nullifier already in its bucket — the check that outlives every record", async () => {
    const reused = await freshEmpty();
    const notes = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const outputs = async (): Promise<[BuiltNote, BuiltNote]> => [
      await buildNote({ amount: 1n, privateKey: randomKey(), blinding: randomKey() }),
      await buildNote({ amount: 0n, privateKey: randomKey(), blinding: randomKey() }),
    ];
    // Synced first: tests above moved the tree without this mirror.
    tree = (await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID)).tree;
    await deposit(1n, await outputs(), notes, [reused, await freshEmpty()]);
    const error = await refusal(async () => deposit(1n, await outputs(), notes, [reused, await freshEmpty()]));
    assert.match(error, /NullifierAlreadySpent/, `unexpected error: ${error}`);
  });

  const setFees = (deposit: number, withdraw: number, feeTreasury: PublicKey | null, signer = authority) =>
    program.methods
      .setPoolAssetFees(ASSET_ID, deposit, withdraw)
      .accountsPartial({ authority: signer.publicKey, federationConfig, splPoolAsset, feeTreasury })
      .signers([signer])
      .rpc();
  let treasury: PublicKey;

  it("sets an asset's fees: the authority only, at most 1%, and a treasury of its own token for a deposit fee", async () => {
    treasury = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, authority.publicKey)).address;
    const otherMint = await createMint(provider.connection, payer, payer.publicKey, null, 6);
    const otherTreasury = (
      await getOrCreateAssociatedTokenAccount(provider.connection, payer, otherMint, authority.publicKey)
    ).address;

    assert.match(await refusal(() => setFees(50, 25, treasury, operator)), /ConstraintHasOne|has one/i);
    assert.match(await refusal(() => setFees(101, 0, treasury)), /PoolFeeOutOfRange/);
    assert.match(await refusal(() => setFees(0, 101, treasury)), /PoolFeeOutOfRange/);
    assert.match(await refusal(() => setFees(50, 0, null)), /PoolFeeOutOfRange/, "a deposit fee needs somewhere to go");
    assert.match(await refusal(() => setFees(50, 0, otherTreasury)), /PoolFeeOutOfRange/, "in the asset's own token");

    await setFees(50, 25, treasury);
    const asset = await program.account.splPoolAsset.fetch(splPoolAsset);
    assert.equal(asset.depositFeeBps, 50);
    assert.equal(asset.withdrawFeeBps, 25);
    assert.equal(asset.prevWithdrawFeeBps, 0, "the fee before the change is kept, for operations already in flight");
    assert.isAbove(asset.withdrawFeeChangedAt.toNumber(), 0);
    assert.isTrue(asset.feeTreasury.equals(treasury));

    // Left out, the treasury stays as it was.
    await setFees(50, 25, null);
    assert.isTrue((await program.account.splPoolAsset.fetch(splPoolAsset)).feeTreasury.equals(treasury));
  });

  it("applies a withdrawal fee at once on an asset that holds nothing: no operation can be in flight", async () => {
    // The launch case: fees set straight after the asset is created.
    const EMPTY_ASSET = 33;
    const emptyAsset = splPoolAssetPda(program.programId, EMPTY_ASSET);
    await program.methods
      .createSplPoolAsset(EMPTY_ASSET, UNCAPPED_TIER_LIMITS)
      .accountsPartial({
        payer: provider.wallet.publicKey,
        federationConfig,
        authority: authority.publicKey,
        mint,
        splPoolAsset: emptyAsset,
        poolAssetTree: poolAssetTreePda(program.programId, EMPTY_ASSET),
        poolTokenVault: poolAssetVaultPda(program.programId, EMPTY_ASSET),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([authority])
      .rpc();
    await program.methods
      .setPoolAssetFees(EMPTY_ASSET, 0, 20)
      .accountsPartial({ authority: authority.publicKey, federationConfig, splPoolAsset: emptyAsset, feeTreasury: null })
      .signers([authority])
      .rpc();
    const asset = await program.account.splPoolAsset.fetch(emptyAsset);
    assert.equal(asset.withdrawFeeBps, 20);
    assert.equal(asset.prevWithdrawFeeBps, 20, "no grace period: the fee is 20 bps from the first operation");
  });

  /// Two fresh notes worth `value` between them, for a deposit test.
  const depositOutputs = async (value: bigint): Promise<[BuiltNote, BuiltNote]> => [
    await buildNote({ amount: value, privateKey: randomKey(), blinding: randomKey() }),
    await buildNote({ amount: 0n, privateKey: randomKey(), blinding: randomKey() }),
  ];

  it("★ a deposit pays exactly the asset's fee to its treasury, and the note is worth the rest", async () => {
    tree = (await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID)).tree;
    const notes = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const AMOUNT = 100_000n;
    const FEE = 500n; // 50 bps

    for (const wrong of [0n, FEE - 1n, FEE + 1n]) {
      const error = await refusal(async () =>
        deposit(AMOUNT, await depositOutputs(AMOUNT - wrong), notes, undefined, { fee: wrong, feeTreasury: treasury })
      );
      assert.match(error, /DepositFeeMismatch/, `a fee of ${wrong}: ${error}`);
    }
    assert.match(
      await refusal(async () => deposit(AMOUNT, await depositOutputs(AMOUNT - FEE), notes, undefined, { fee: FEE })),
      /FeeTreasuryMismatch/,
      "a fee with nowhere to go"
    );
    assert.match(
      await refusal(async () =>
        deposit(AMOUNT, await depositOutputs(AMOUNT - FEE), notes, undefined, { fee: FEE, feeTreasury: depositorAta })
      ),
      /FeeTreasuryMismatch/,
      "a fee paid back to the depositor"
    );
    // A note worth the whole amount — the fee left in the pool, unbacked.
    assert.match(
      await refusal(async () =>
        deposit(AMOUNT, await depositOutputs(AMOUNT), notes, undefined, { fee: FEE, provedValue: AMOUNT, feeTreasury: treasury })
      ),
      /InvalidJoinSplitProof/
    );

    const before = {
      vault: (await getAccount(provider.connection, poolTokenVault)).amount,
      treasury: (await getAccount(provider.connection, treasury)).amount,
      depositor: (await getAccount(provider.connection, depositorAta)).amount,
      outstanding: BigInt((await program.account.splPoolAsset.fetch(splPoolAsset)).limits.outstanding.toString()),
    };
    await deposit(AMOUNT, await depositOutputs(AMOUNT - FEE), notes, undefined, { fee: FEE, feeTreasury: treasury });
    const asset = await program.account.splPoolAsset.fetch(splPoolAsset);
    assert.equal((before.depositor - (await getAccount(provider.connection, depositorAta)).amount).toString(), "100000");
    assert.equal(((await getAccount(provider.connection, poolTokenVault)).amount - before.vault).toString(), "99500");
    assert.equal(((await getAccount(provider.connection, treasury)).amount - before.treasury).toString(), "500");
    assert.equal(
      (BigInt(asset.limits.outstanding.toString()) - before.outstanding).toString(),
      "99500",
      "the pool owes its notes only what reached the vault"
    );
  });

  it("the operator's own deposits pay no deposit fee: those users paid the bridge's", async () => {
    const operatorAta = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, operator.publicKey)).address;
    await mintTo(provider.connection, payer, mint, operatorAta, payer, 100_000);
    const notes = [dummyNoteCiphertext(), dummyNoteCiphertext()];
    const own = { depositor: operator, depositorTokenAccount: operatorAta };
    assert.match(
      await refusal(async () =>
        deposit(100_000n, await depositOutputs(99_500n), notes, undefined, { ...own, fee: 500n, feeTreasury: treasury })
      ),
      /DepositFeeMismatch/
    );
    const before = (await getAccount(provider.connection, poolTokenVault)).amount;
    await deposit(100_000n, await depositOutputs(100_000n), notes, undefined, own);
    assert.equal(((await getAccount(provider.connection, poolTokenVault)).amount - before).toString(), "100000");
  });

  it("★ a withdrawal's fee comes out of its payout at settlement, inside the operator's lump", async () => {
    tree = (await syncAssetTree(new AssetLeafIndexer(provider.connection, program.programId, { refreshIntervalMs: 0 }), ASSET_ID)).tree;
    const note = await buildNote({ amount: 200_000n, privateKey: randomKey(), blinding: randomKey() });
    const { indices } = await deposit(
      201_005n,
      [note, (await depositOutputs(0n))[0]],
      [dummyNoteCiphertext(), dummyNoteCiphertext()],
      undefined,
      { fee: 1_005n, feeTreasury: treasury }
    );

    const kept: [BuiltNote, BuiltNote] = await depositOutputs(99_000n);
    const owner = Keypair.generate().publicKey;
    // 101_000 out: 1_000 to the relayer, 1% of the 100_000 left as the withdrawal fee, 99_000 to the wallet.
    const { proof, opening } = await spend(
      [{ note, leafIndex: indices[0] }, { note: await freshEmpty(), leafIndex: 0 }],
      kept,
      101_000n,
      { fee: 1_000n, payout: { recipient: owner, amount: 99_000n } }
    );
    const opRecordKey = joinSplitOpRecordPda(program.programId, proof.nullifiers[0]);
    const onChain = await program.account.joinSplitOpRecord.fetch(opRecordKey);
    const recipient = (await getOrCreateAssociatedTokenAccount(provider.connection, payer, mint, owner)).address;
    const federationAta = await operatorAta();

    const plan = planJoinSplitSettlement([
      {
        id: opRecordKey.toBase58(),
        assetId: onChain.assetId,
        owed: BigInt(onChain.owed.toString()),
        feeZat: BigInt(onChain.fee.toString()),
        withdrawFeeBps: 100,
        createdAt: Number(onChain.createdAt),
        action: "WithdrawToSolana",
        recipient: owner.toBase58(),
        payoutCommitment: Buffer.from(onChain.payoutCommitment),
        payoutSalt: opening.salt,
        payoutAmount: opening.amount,
      },
    ]);
    const batch = plan.batches[0];
    assert.equal(batch.withdrawFeeValue, 1_000n);
    const before = (await getAccount(provider.connection, federationAta)).amount;
    await settle([opRecordKey], [relayer.publicKey], [recipient], batch.openings);
    assert.equal((await getAccount(provider.connection, recipient)).amount.toString(), "99000");
    assert.equal(
      ((await getAccount(provider.connection, federationAta)).amount - before).toString(),
      "2000",
      "both fees, as one lump"
    );

    // Back to no fees, as this suite found the asset.
    await setFees(0, 0, null);
  });
});
