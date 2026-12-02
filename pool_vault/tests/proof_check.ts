import { assert } from "chai";
import { Keypair } from "@solana/web3.js";
import { randomBytes } from "crypto";
import { JoinSplitProofVerifier } from "../federation/proof_check";
import {
  ClientAssetTree,
  JoinSplitProofArgs,
  deriveNoteAddress,
  emptyNote,
  encryptNote,
  generateJoinSplitProof,
  joinSplitExtDataHash,
  publicAmountField,
} from "../scripts/join_split";

const ASSET_ID = 40;
const AMOUNT = 1_000_000n;

const randomField = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));

describe("local join-split proof verification", function () {
  this.timeout(120_000);
  const verifier = new JoinSplitProofVerifier();
  const depositor = Keypair.generate().publicKey;
  let proof: JoinSplitProofArgs;
  let extDataHash: bigint;
  let notes: Buffer[];

  before(async () => {
    const viewing = await deriveNoteAddress(randomBytes(64));
    const funded = await encryptNote(viewing.address, AMOUNT, viewing.privateKey);
    const empty = await encryptNote(viewing.address, 0n, viewing.privateKey);
    notes = [funded.ciphertext, empty.ciphertext];
    extDataHash = await joinSplitExtDataHash(ASSET_ID, depositor, 0n, Buffer.alloc(32), notes);
    proof = await generateJoinSplitProof(
      [
        { note: await emptyNote(randomField(), randomField()), leafIndex: 0 },
        { note: await emptyNote(randomField(), randomField()), leafIndex: 0 },
      ],
      [funded.note, empty.note],
      new ClientAssetTree(),
      extDataHash,
      { depositing: AMOUNT }
    );
  });

  const encoded = (patch: Partial<JoinSplitProofArgs> = {}) => {
    const p = { ...proof, ...patch };
    return { root: p.root, nullifiers: p.nullifiers, commitments: p.commitments, proofA: p.proofA, proofB: p.proofB, proofC: p.proofC };
  };

  it("verifies an honest proof decoded from the program's byte encoding", async () => {
    assert.isTrue(await verifier.verify(encoded(), publicAmountField(AMOUNT, 0n), extDataHash));
  });

  it("rejects the same proof bound to a different fee, relayer or payload", async () => {
    const otherFee = await joinSplitExtDataHash(ASSET_ID, depositor, 1n, Buffer.alloc(32), notes);
    const otherRelayer = await joinSplitExtDataHash(ASSET_ID, Keypair.generate().publicKey, 0n, Buffer.alloc(32), notes);
    const otherPayload = await joinSplitExtDataHash(ASSET_ID, depositor, 0n, randomBytes(32), notes);
    for (const hash of [otherFee, otherRelayer, otherPayload]) {
      assert.isFalse(await verifier.verify(encoded(), publicAmountField(AMOUNT, 0n), hash));
    }
  });

  it("rejects a different public amount: what the program builds from `owed` or the deposit", async () => {
    assert.isFalse(await verifier.verify(encoded(), publicAmountField(AMOUNT + 1n, 0n), extDataHash));
    assert.isFalse(await verifier.verify(encoded(), publicAmountField(0n, AMOUNT), extDataHash));
  });

  it("rejects a changed root, nullifier or commitment", async () => {
    const flip = (bytes: number[]) => [...bytes.slice(0, 31), bytes[31] ^ 1];
    assert.isFalse(await verifier.verify(encoded({ root: flip(proof.root) }), publicAmountField(AMOUNT, 0n), extDataHash));
    assert.isFalse(
      await verifier.verify(encoded({ nullifiers: [flip(proof.nullifiers[0]), proof.nullifiers[1]] }), publicAmountField(AMOUNT, 0n), extDataHash)
    );
    assert.isFalse(
      await verifier.verify(encoded({ commitments: [proof.commitments[0], flip(proof.commitments[1])] }), publicAmountField(AMOUNT, 0n), extDataHash)
    );
  });

  it("returns false, never throws, for corrupted or garbage proof bytes", async () => {
    const garbage = encoded({ proofA: [...randomBytes(64)], proofB: [...randomBytes(128)], proofC: [...randomBytes(64)] });
    assert.isFalse(await verifier.verify(garbage, publicAmountField(AMOUNT, 0n), extDataHash));
    const zeros = encoded({ proofA: Array(64).fill(0), proofB: Array(128).fill(0), proofC: Array(64).fill(0) });
    assert.isFalse(await verifier.verify(zeros, publicAmountField(AMOUNT, 0n), extDataHash));
  });
});
