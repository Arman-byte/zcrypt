//! The app's pool machinery, without a browser.

import { assert } from "chai";
import { randomBytes } from "crypto";

import {
  AssetCacheStore,
  AssetPage,
  CachedAsset,
  syncAsset,
  unpackAssetLeaves,
  unpackAssetNotes,
} from "../app/src/pool/asset_sync";
import { AssetScanResult, JoinSplitProveResult, NoteAddressResult, perform } from "../app/src/pool/work";
import { assetDepositInstructions, depositSplit, poolDepositAssetInstruction, unitsFrom } from "../app/src/pool/asset_deposit";
import { NATIVE_MINT } from "@solana/spl-token";
import {
  ClientAssetTree,
  JOIN_SPLIT_ARTIFACT_FILES,
  deriveNoteAddress,
  encryptNote,
  noteNullifier,
  tryDecryptNote,
} from "../scripts/join_split";
import { deriveNoteSeed } from "../scripts/note_derivation";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { genX25519Keypair, rawX25519Pubkey } from "../scripts/stealth";

const PROGRAM_ID = new PublicKey("5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4");

function memoryStore(): AssetCacheStore & { held: Map<string, CachedAsset> } {
  const held = new Map<string, CachedAsset>();
  return {
    held,
    read: async (programId, assetId) => held.get(`${programId}:${assetId}`) ?? null,
    write: async (programId, assetId, asset) => void held.set(`${programId}:${assetId}`, asset),
  };
}

function source(entries: AssetPage["leaves"], pageSize = 1_000) {
  const asked: number[] = [];
  return {
    asked,
    assetLeaves: async (_assetId: number, fromIndex: number): Promise<AssetPage> => {
      asked.push(fromIndex);
      return { leaves: entries.slice(fromIndex, fromIndex + pageSize), total: entries.length };
    },
  };
}

const leafEntry = (i: number): AssetPage["leaves"][number] => ({
  index: i,
  leaf: i.toString(16).padStart(64, "0"),
  note: i.toString(16).padStart(112, "0"),
  nullifier: (i + 0x1000).toString(16).padStart(64, "0"),
});

describe("the app's asset sync", () => {
  it("pulls a whole asset and keeps the notes with the leaves", async () => {
    const entries = [leafEntry(0), leafEntry(1), leafEntry(2)];
    const store = memoryStore();
    const synced = await syncAsset(source(entries), store, "prog", 3);

    assert.deepEqual(synced.leaves, entries.map((e) => e.leaf));
    assert.deepEqual(synced.notes, entries.map((e) => e.note));
    assert.deepEqual(synced.nullifiers, entries.map((e) => e.nullifier));
    assert.equal(synced.fromCache, 0);

    // Packed one string each, so a big asset isn't thousands of short strings.
    const cached = store.held.get("prog:3")!;
    assert.equal(unpackAssetLeaves(cached.leavesHex).length, 3);
    assert.equal(unpackAssetNotes(cached.notesHex).length, 3);
  });

  it("keeps what it has and asks only from a rounded cursor", async () => {
    const entries = Array.from({ length: 2_500 }, (_, i) => leafEntry(i));
    const store = memoryStore();
    await syncAsset(source(entries), store, "prog", 3);

    const again = source(entries);
    const second = await syncAsset(again, store, "prog", 3);
    assert.equal(second.leaves.length, 2_500);
    assert.isAbove(second.fromCache, 0, "the second visit starts from the cache");
    assert.equal(again.asked[0] % 1_000, 0);
    assert.equal(again.asked[0], 2_000);
  });

  it("throws the copy away when the overlap disagrees", async () => {
    const entries = Array.from({ length: 5 }, (_, i) => leafEntry(i));
    const store = memoryStore();
    await syncAsset(source(entries), store, "prog", 3);

    // A different chain: same length, different leaf.
    const replaced = entries.map((e, i) => (i === 2 ? { ...e, leaf: "ff".repeat(32) } : e));
    const synced = await syncAsset(source(replaced), store, "prog", 3);
    assert.deepEqual(synced.leaves, replaced.map((e) => e.leaf));
    assert.equal(synced.fetched, 5, "it re-read the whole asset from nothing after finding the mismatch");
    assert.equal(synced.fromCache, 5, "and it did start from a cache, which is what makes this the stale path");
  });

  it("rebuilds from nothing if the cached notes and leaves disagree in length", async () => {
    const entries = [leafEntry(0), leafEntry(1)];
    const store = memoryStore();
    store.held.set("prog:3", { leavesHex: entries[0].leaf + entries[1].leaf, notesHex: entries[0].note, nullifiersHex: "aa".repeat(32) });

    const synced = await syncAsset(source(entries), store, "prog", 3);
    assert.equal(synced.fromCache, 2, "it saw a cache...");
    assert.deepEqual(synced.leaves, entries.map((e) => e.leaf));
    assert.deepEqual(synced.notes, entries.map((e) => e.note), "...and refused to use the broken half of it");
  });

  it("an asset nobody has used yet is empty, not an error", async () => {
    const synced = await syncAsset(source([]), memoryStore(), "prog", 99);
    assert.deepEqual(synced.leaves, []);
  });
});

describe("the app's worker, over hidden note values", () => {
  const signature = new Uint8Array(randomBytes(64));
  const artifacts = JOIN_SPLIT_ARTIFACT_FILES;
  const noCircuit = async (): Promise<never> => {
    throw new Error("this job should not need the circuit");
  };
  const federation = rawX25519Pubkey(genX25519Keypair().publicKey);
  const RELAYER = new PublicKey("11111111111111111111111111111112");
  const spendFields = {
    signer: RELAYER.toBase58(),
    fee: "0",
    intent: { action: 1 },
    // What the withdrawal's wallet is paid: committed in the proof.
    payoutAmount: "1",
    compliancePublicKey: Uint8Array.from(federation),
  };

  async function anAsset(seed: Uint8Array) {
    await perform({ kind: "open", signature: seed }, noCircuit);
    const address = ((await perform({ kind: "note-address" }, noCircuit)) as NoteAddressResult).address;
    const mine = {
      notePubkey: BigInt(`0x${address.notePubkey}`),
      viewPubkey: Buffer.from(address.viewPubkey, "hex"),
    };
    const stranger = (await deriveNoteAddress(Buffer.from(randomBytes(32)))).address;

    const outputs = [
      await encryptNote(mine, 700_000n),
      await encryptNote(stranger, 250_000n),
      await encryptNote(mine, 300_000n),
    ];
    const tree = new ClientAssetTree();
    for (const output of outputs) await tree.insert(output.note.commitment);
    return {
      tree,
      leaves: outputs.map((o) => o.note.commitment.toString(16).padStart(64, "0")),
      notes: outputs.map((o) => o.ciphertext.toString("hex")),
    };
  }

  it("finds this wallet's notes and their amounts, and nobody else's", async () => {
    const asset = await anAsset(signature);
    const result = (await perform(
      {
        kind: "asset-scan",
        leaves: asset.leaves,
        notes: asset.notes,
        nullifiers: [],
        programId: PROGRAM_ID.toBase58(),
      },
      noCircuit
    )) as AssetScanResult;

    assert.deepEqual(
      result.notes.map((n) => ({ leafIndex: n.leafIndex, amount: n.amount })),
      [
        { leafIndex: 0, amount: "700000" },
        { leafIndex: 2, amount: "300000" },
      ],
      "the stranger's note at index 1 is not ours to see"
    );
    assert.isFalse(result.notes.some((n) => n.spent));
  });

  it("marks a note spent from the feed's nullifiers alone, without asking about it", async () => {
    const asset = await anAsset(signature);
    const empty = (await perform(
      { kind: "asset-scan", leaves: asset.leaves, notes: asset.notes, nullifiers: [], programId: PROGRAM_ID.toBase58() },
      noCircuit
    )) as AssetScanResult;
    assert.isFalse(empty.notes[0].spent, "nothing is spent while the nullifier set is empty");

    const viewing = await deriveNoteAddress(deriveNoteSeed(signature));
    const mine = await tryDecryptNote(viewing, Buffer.from(asset.notes[0], "hex"), BigInt(`0x${asset.leaves[0]}`));
    assert.isNotNull(mine);
    const nullifier = await noteNullifier(mine!, 0);
    const spentNullifier = nullifier.toString(16).padStart(64, "0");

    const after = (await perform(
      {
        kind: "asset-scan",
        leaves: asset.leaves,
        notes: asset.notes,
        nullifiers: [spentNullifier],
        programId: PROGRAM_ID.toBase58(),
      },
      noCircuit
    )) as AssetScanResult;
    assert.isTrue(after.notes[0].spent, "and spent once its nullifier is in the feed");
    assert.isFalse(after.notes[1].spent, "the other one is untouched");
  });

  it("proves a join-split from the notes themselves, not from what the page claims", async function () {
    this.timeout(120_000);
    const asset = await anAsset(signature);

    const proof = (await perform(
      {
        kind: "join-split-prove",
        assetId: 3,
        leaves: asset.leaves,
        notes: asset.notes,
        spend: [0],
        owed: "11000",
        ...spendFields,
        artifacts,
      },
      async () => {
        throw new Error("artifacts were passed");
      }
    )) as JoinSplitProveResult;

    assert.lengthOf(proof.nullifiers, 2);
    assert.lengthOf(proof.commitments, 2);
    assert.lengthOf(proof.noteCiphertexts, 2);
    assert.equal(proof.noteCiphertexts[0].length, 112, "every output carries a note, including the empty one");
    assert.lengthOf(proof.proofA, 64);
    assert.lengthOf(proof.proofB, 128);
    assert.lengthOf(proof.proofC, 64);
    assert.deepEqual(proof.root, [...Buffer.from((await asset.tree.root()).toString(16).padStart(64, "0"), "hex")]);
  });

  it("proves a deposit: the same circuit, run the other way", async function () {
    this.timeout(120_000);
    // Nothing is spent — both input slots are empty and the value arrives.
    const proof = (await perform(
      {
        kind: "join-split-prove",
        assetId: 3,
        leaves: [],
        notes: [],
        spend: [],
        owed: "0",
        depositing: "250000",
        // A deposit has no relayer and no intent: the depositor signs it.
        signer: RELAYER.toBase58(),
        fee: "0",
        artifacts,
      },
      noCircuit
    )) as JoinSplitProveResult;
    assert.lengthOf(proof.commitments, 2);
    assert.lengthOf(proof.noteCiphertexts, 2);
  });

  it("refuses an operation that both deposits and pays out", async function () {
    this.timeout(120_000);
    const asset = await anAsset(signature);
    try {
      await perform(
        {
          kind: "join-split-prove",
          assetId: 3,
          leaves: asset.leaves,
          notes: asset.notes,
          spend: [0],
          owed: "1000",
          depositing: "1000",
          ...spendFields,
          artifacts,
        },
        noCircuit
      );
      assert.fail("expected a refusal");
    } catch (err) {
      // The two directions need different account lists on chain, so one instruction cannot be both.
      assert.match(String(err), /one way/);
    }
  });

  it("refuses to spend more than the notes hold, and to spend what isn't ours", async function () {
    this.timeout(120_000);
    const asset = await anAsset(signature);
    const fail = async (job: any) => {
      try {
        await perform(job, async () => {
          throw new Error("artifacts were passed");
        });
        return "not refused";
      } catch (err) {
        return String(err);
      }
    };

    assert.match(
      await fail({
        kind: "join-split-prove",
        assetId: 3,
        leaves: asset.leaves,
        notes: asset.notes,
        spend: [0],
        owed: "800000",
        ...spendFields,
        artifacts,
      }),
      /less than/
    );

    // Leaf 1 is the stranger's.
    assert.match(
      await fail({
        kind: "join-split-prove",
        assetId: 3,
        leaves: asset.leaves,
        notes: asset.notes,
        spend: [1],
        owed: "1",
        ...spendFields,
        artifacts,
      }),
      /not a note this wallet can spend/
    );
  });
});

describe("typing an amount to shield", () => {
  // ZEC and Zolana ZEC both have 8 decimals; USDC has 6.
  it("reads a decimal amount into base units", () => {
    assert.equal(unitsFrom("1", 8), 100_000_000n);
    assert.equal(unitsFrom("0.5", 8), 50_000_000n);
    assert.equal(unitsFrom("12.34567891", 8), 1_234_567_891n);
    assert.equal(unitsFrom(" 2.5 ", 6), 2_500_000n);
    assert.equal(unitsFrom("0", 8), 0n);
    assert.equal(unitsFrom(".5", 8), 50_000_000n);
    assert.equal(unitsFrom("3.", 8), 300_000_000n);
  });

  it("★ refuses more precision than the token has, rather than rounding it away", () => {
    assert.throws(() => unitsFrom("1.123456789", 8), /8 decimal places/);
    assert.throws(() => unitsFrom("0.0000001", 6), /6 decimal places/);
  });

  it("refuses anything that isn't a number", () => {
    for (const bad of ["", " ", ".", "-1", "1e9", "1.2.3", "abc", "0x10"]) {
      assert.throws(() => unitsFrom(bad, 8), /amount, in numbers/, `"${bad}" must be refused`);
    }
  });
});

describe("the deposit instruction", () => {
  it("lays its arguments out exactly as the program reads them", () => {
    const programId = PROGRAM_ID;
    const depositor = new PublicKey("11111111111111111111111111111112");
    const thirtyTwo = (fill: number) => [...Buffer.alloc(32, fill)];
    const instruction = poolDepositAssetInstruction({
      programId,
      depositor,
      asset: { assetId: 7, mint: new PublicKey("11111111111111111111111111111113") },
      amount: 1_000_000n,
      proof: {
        root: thirtyTwo(1),
        nullifiers: [thirtyTwo(2), thirtyTwo(3)],
        commitments: [thirtyTwo(4), thirtyTwo(5)],
        noteCiphertexts: ["aa".repeat(56), "bb".repeat(56)],
        proofA: [...Buffer.alloc(64, 6)],
        proofB: [...Buffer.alloc(128, 7)],
        proofC: [...Buffer.alloc(64, 8)],
      },
    });

    const data = instruction.data;
    let at = 8; // discriminator
    assert.equal(data[at], 7, "asset id");
    at += 1;
    assert.deepEqual([...data.subarray(at, at + 32)], thirtyTwo(1), "root");
    at += 32 + 64 + 64; // root, two nullifiers, two commitments
    assert.equal(data.subarray(at, at + 112).toString("hex"), "aa".repeat(56) + "bb".repeat(56), "both notes");
    at += 112;
    assert.equal(data.readBigUInt64LE(at), 1_000_000n, "amount, little-endian");
    at += 8;
    assert.equal(data.readBigUInt64LE(at), 0n, "no deposit fee on an asset that sets none");
    at += 8;
    assert.equal(data.length, at + 64 + 128 + 64, "and the proof, with nothing after it");

    // With no fee, the treasury is left out: the program's own id, read-only.
    const treasuryKey = instruction.keys[9];
    assert.isTrue(treasuryKey.pubkey.equals(programId));
    assert.isFalse(treasuryKey.isWritable);
  });

  it("encodes the asset's deposit fee, and pays it to the asset's treasury", () => {
    const treasury = new PublicKey("11111111111111111111111111111114");
    const proof = {
      root: [...Buffer.alloc(32)],
      nullifiers: [[...Buffer.alloc(32, 2)], [...Buffer.alloc(32, 3)]],
      commitments: [[...Buffer.alloc(32)], [...Buffer.alloc(32)]],
      noteCiphertexts: ["aa".repeat(56), "bb".repeat(56)],
      proofA: [...Buffer.alloc(64)],
      proofB: [...Buffer.alloc(128)],
      proofC: [...Buffer.alloc(64)],
    };
    const asset = { assetId: 7, mint: new PublicKey("11111111111111111111111111111113"), depositFeeBps: 25 };
    const build = (feeTreasury?: PublicKey) =>
      poolDepositAssetInstruction({
        programId: PROGRAM_ID,
        depositor: new PublicKey("11111111111111111111111111111112"),
        asset: { ...asset, feeTreasury },
        amount: 1_000_000n,
        proof,
      });
    assert.throws(() => build(), /treasury/, "a fee with nowhere to go is refused before the wallet sees it");
    const instruction = build(treasury);
    assert.equal(instruction.data.readBigUInt64LE(8 + 1 + 32 + 64 + 64 + 112 + 8), 2_500n, "25 bps of the amount");
    assert.isTrue(instruction.keys[9].pubkey.equals(treasury));
    assert.isTrue(instruction.keys[9].isWritable);
    assert.deepEqual(depositSplit(asset, 1_000_000n), { fee: 2_500n, value: 997_500n });
  });

  it("★ the largest deposit a wallet sends — wrapping SOL first, and paying a fee — fits one transaction", () => {
    const proof = {
      root: [...Buffer.alloc(32)],
      nullifiers: [[...Buffer.alloc(32, 2)], [...Buffer.alloc(32, 3)]],
      commitments: [[...Buffer.alloc(32)], [...Buffer.alloc(32)]],
      noteCiphertexts: ["aa".repeat(56), "bb".repeat(56)],
      proofA: [...Buffer.alloc(64)],
      proofB: [...Buffer.alloc(128)],
      proofC: [...Buffer.alloc(64)],
    };
    for (const depositFeeBps of [0, 25]) {
      for (const held of [0n, 10n ** 12n]) {
        const depositor = Keypair.generate().publicKey;
        const instructions = assetDepositInstructions({
          programId: PROGRAM_ID,
          depositor,
          asset: { assetId: 2, mint: NATIVE_MINT, depositFeeBps, feeTreasury: Keypair.generate().publicKey },
          amount: 10n ** 9n,
          proof,
          held,
        });
        const transaction = new Transaction({
          feePayer: depositor,
          blockhash: PublicKey.default.toBase58(),
          lastValidBlockHeight: 0,
        }).add(...instructions);
        // One signature: the wallet's, which is also the fee payer.
        const size = transaction.serializeMessage().length + 1 + 64;
        console.log(`      ${depositFeeBps} bps, ${held === 0n ? "wrapping SOL" : "holding wSOL"}: ${size} bytes`);
        assert.isAtMost(size, 1232);
      }
    }
  });
});
