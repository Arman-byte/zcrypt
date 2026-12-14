import { assert } from "chai";
import { Keypair } from "@solana/web3.js";

import { AssetDecoys, OutflowLimit, coverInputs, coverRefusal } from "../federation/asset_decoys";
import { JoinSplitProofVerifier } from "../federation/proof_check";
import { OpAction, decodeJoinSplitPayload, encodeJoinSplitPayload } from "../federation/op_payload";
import { commonSizeUnits, decimalUnits } from "../scripts/common_sizes";
import { encryptNote, joinSplitExtDataHash, publicAmountField } from "../scripts/join_split";
import { shieldedPayloadHash } from "../scripts/sol_pool";
import { decryptComplianceEnvelope, genX25519Keypair, rawX25519Pubkey } from "../scripts/stealth";

const NOW_S = 1_800_000_000;
const SOL = 1_000_000_000n;

const limit = (overrides: Partial<OutflowLimit> = {}): OutflowLimit => ({
  maxOutflowPerWindow: 100n * SOL,
  windowSeconds: 3_600,
  windowStart: NOW_S - 60,
  windowOutflow: 0n,
  ...overrides,
});

describe("asset cover: what it may spend", () => {
  const base = { owed: 5n * SOL, bucket: 10n * SOL, coverInWindow: 0n, nowSeconds: NOW_S, userReserveBps: 5_000 };

  it("pays a cover the budget and the users' reserve both allow", () => {
    assert.isNull(coverRefusal({ ...base, limit: limit() }));
  });

  it("refuses one the hourly budget can't pay for yet", () => {
    assert.match(coverRefusal({ ...base, bucket: 4n * SOL, limit: limit() })!, /budget/);
  });

  it("never takes the outflow the users' reserve keeps for them", () => {
    // 100 SOL an hour, half kept for users: 44 already out + 5 fits, + 7 doesn't.
    assert.isNull(coverRefusal({ ...base, limit: limit({ windowOutflow: 44n * SOL }) }));
    assert.match(coverRefusal({ ...base, owed: 7n * SOL, limit: limit({ windowOutflow: 44n * SOL }) })!, /kept for users/);
  });

  it("counts the covers it made this window on top of the program's total, landed or not", () => {
    assert.match(
      coverRefusal({ ...base, coverInWindow: 46n * SOL, limit: limit({ windowOutflow: 0n }) })!,
      /kept for users/
    );
  });

  it("reads an expired outflow window as empty, as the program will on the next spend", () => {
    const stale = limit({ windowStart: NOW_S - 3_600, windowOutflow: 100n * SOL });
    assert.isNull(coverRefusal({ ...base, limit: stale }));
  });
});

describe("asset cover: common sizes", () => {
  it("turns the app's sizes into exact base units", () => {
    assert.deepEqual(commonSizeUnits("SOL", 9), [SOL / 10n, SOL / 2n, SOL, 5n * SOL, 10n * SOL]);
    assert.deepEqual(commonSizeUnits("ZEC", 8), [1_000_000n, 5_000_000n, 10_000_000n, 50_000_000n, 100_000_000n]);
    assert.deepEqual(commonSizeUnits("USDC", 6), [1_000_000n, 5_000_000n, 10_000_000n, 100_000_000n, 1_000_000_000n]);
    assert.deepEqual(commonSizeUnits("BONK", 5), []);
  });

  it("refuses an amount it can't represent exactly", () => {
    assert.throws(() => decimalUnits("0.123456789", 8), /decimal places/);
    assert.throws(() => decimalUnits("1e3", 6), /not an amount/);
  });
});

describe("asset cover: which float notes pay it", () => {
  const note = (amount: bigint, id: string) => ({ id, note: { amount } });
  it("takes the smallest single note that covers it", () => {
    assert.deepEqual(coverInputs([note(5n, "a"), note(3n, "b"), note(9n, "c")], 4n)?.map((n) => n.id), ["a"]);
  });
  it("★ else the cheapest pair that does — how a float of exact common sizes pays the largest cover", () => {
    // Float notes of exactly 10 can't each pay 10 plus the fee; two can.
    assert.deepEqual(coverInputs([note(10n, "a"), note(10n, "b"), note(3n, "c")], 11n)?.map((n) => n.id), ["c", "a"]);
    assert.isNull(coverInputs([note(4n, "a"), note(5n, "b")], 10n), "nothing pays it");
    assert.isNull(coverInputs([], 1n));
  });
});

describe("asset cover: the Cover intent", () => {
  it("round-trips on the join-split path", () => {
    assert.deepEqual(decodeJoinSplitPayload(encodeJoinSplitPayload({ action: OpAction.Cover })), { action: OpAction.Cover });
  });
});

describe("asset cover: a real cover", function () {
  this.timeout(120_000);

  const ASSET = 41;
  const FEE = 50_000n;
  const sizes = commonSizeUnits("SOL", 9);
  const programId = Keypair.generate().publicKey;
  const compliance = genX25519Keypair();

  function fakes(options: { coverPerHour?: bigint; random?: (n: number) => number } = {}) {
    const wallet = Keypair.generate();
    const leaves: { index: number; leaf: string; note: string; nullifier: string }[] = [];
    const program: any = {
      programId,
      account: {
        splPoolAsset: {
          fetch: async () => ({
            limits: {
              maxOutflowPerWindow: (1_000n * SOL).toString(),
              windowSeconds: "3600",
              windowStart: String(NOW_S - 60),
              windowOutflow: "0",
            },
          }),
        },
        solFederationConfig: {
          fetch: async () => ({ complianceViewingPubkey: [...rawX25519Pubkey(compliance.publicKey)] }),
        },
      },
    };
    const cover = new AssetDecoys({
      connection: null as any,
      program,
      wallet,
      leaves: { assetLeaves: async (_id, from) => ({ total: leaves.length, leaves: leaves.slice(from) }) },
      assets: [{ assetId: ASSET, sizes, coverPerHour: options.coverPerHour ?? 100n * SOL }],
      fee: () => FEE,
      windowMs: 30_000,
      now: () => NOW_S * 1000,
      random: options.random,
    });
    const fund = async (amount: bigint) => {
      const { note, ciphertext } = await encryptNote(await cover.address(), amount);
      leaves.push({
        index: leaves.length,
        leaf: note.commitment.toString(16).padStart(64, "0"),
        note: ciphertext.toString("hex"),
        nullifier: Keypair.generate().publicKey.toBuffer().toString("hex"),
      });
    };
    return { cover, wallet, fund };
  }

  it("is an exit at a common size, with a proof the relayer accepts and an intent only the federation reads", async () => {
    const { cover, wallet, fund } = fakes();
    await fund(20n * SOL);

    const body = (await cover.nextOp(ASSET))!;
    assert.isNotNull(body);
    const owed = BigInt(body.owed);
    assert.include(sizes.map((size) => size + FEE), owed, "a common size plus the published fee");
    assert.equal(BigInt(body.fee), FEE);

    // Exactly the relayer's check on a user's `/v1/join-split`.
    const payload = {
      ephemeralPubkey: Buffer.from(body.ephemeralPubkey),
      iv: Buffer.from(body.iv),
      ciphertext: Buffer.from(body.ciphertext),
      tag: Buffer.from(body.tag),
    };
    const ext = await joinSplitExtDataHash(ASSET, wallet.publicKey, FEE, shieldedPayloadHash(payload), body.notes.map((n) => Buffer.from(n)), Buffer.from(body.payoutCommitment));
    const verified = await new JoinSplitProofVerifier().verify(body, publicAmountField(0n, owed), ext);
    assert.isTrue(verified, "the proof verifies for the owed the program will pay");

    const intent = decodeJoinSplitPayload(decryptComplianceEnvelope(compliance.privateKey, payload));
    assert.equal(intent.action, OpAction.Cover);
  });

  it("★ pays the largest cover from two float notes of exactly the largest common size", async () => {
    const largest = sizes[sizes.length - 1];
    const { cover, wallet, fund } = fakes({ random: (n) => n - 1 });
    await fund(largest);
    await fund(largest);
    const body = (await cover.nextOp(ASSET))!;
    assert.isNotNull(body, "two notes of the size pay that size plus the fee");
    assert.equal(BigInt(body.owed), largest + FEE);
    const payload = {
      ephemeralPubkey: Buffer.from(body.ephemeralPubkey),
      iv: Buffer.from(body.iv),
      ciphertext: Buffer.from(body.ciphertext),
      tag: Buffer.from(body.tag),
    };
    const ext = await joinSplitExtDataHash(ASSET, wallet.publicKey, FEE, shieldedPayloadHash(payload), body.notes.map((n) => Buffer.from(n)), Buffer.from(body.payoutCommitment));
    assert.isTrue(await new JoinSplitProofVerifier().verify(body, publicAmountField(0n, largest + FEE), ext), "a two-input proof verifies");
    assert.isNull(await cover.nextOp(ASSET), "both notes are in that cover");
  });

  it("won't spend the same note twice before the chain has seen the first", async () => {
    const { cover, fund } = fakes();
    await fund(20n * SOL);
    assert.isNotNull(await cover.nextOp(ASSET));
    assert.isNull(await cover.nextOp(ASSET), "the only note is already in a cover");
  });

  it("goes short, rather than pay, when the float's notes are too small", async () => {
    const { cover, fund } = fakes();
    // Below the smallest cover (0.1 SOL plus the fee), whichever size is drawn.
    await fund(SOL / 20n);
    assert.isNull(await cover.nextOp(ASSET));
  });

  it("goes short once the hourly budget is spent", async () => {
    const { cover, fund } = fakes({ coverPerHour: 1n, random: (n) => n - 1 });
    await fund(20n * SOL);
    await fund(20n * SOL);
    assert.isNotNull(await cover.nextOp(ASSET));
    assert.isNull(await cover.nextOp(ASSET), "a second note, but no budget for it");
  });
});
