// Which notes the Pools page spends for an amount (app/src/pool/vault_plan.ts).

import { assert } from "chai";
import { convertAt, inputFor, planConversion, settledHoldings } from "../app/src/pool/vault_plan";
import { VAULT_RATE_SCALE } from "../app/src/api/chain";

const notes = (...amounts: number[]) => amounts.map((amount, leafIndex) => ({ leafIndex, amount: BigInt(amount) }));

describe("the Pools page's plan for an amount", () => {
  it("a note of exactly the amount is spent whole", () => {
    assert.deepEqual(planConversion(notes(50, 30, 20), 30n), [{ spend: [1] }]);
  });

  it("two notes that add up exactly are spent whole, together", () => {
    assert.deepEqual(planConversion(notes(50, 30, 20), 70n), [{ spend: [0, 2] }]);
  });

  it("otherwise the smallest note that covers it is split", () => {
    assert.deepEqual(planConversion(notes(50, 30, 20), 25n), [{ spend: [1], take: 25n }]);
  });

  it("more than any one note: the two largest whole, then a split of what's left", () => {
    assert.deepEqual(planConversion(notes(50, 30, 20, 25), 95n), [
      { spend: [0, 1] },
      { spend: [2], take: 15n },
    ]);
  });

  it("never takes more than asked: a second whole note only when the two still fit", () => {
    // The two largest are 100, past 71: the 70 goes whole, and 1 of the 15 is split off.
    assert.deepEqual(planConversion(notes(70, 30, 25, 15), 71n), [{ spend: [0] }, { spend: [3], take: 1n }]);
    // What the browser run hit: half of 14,003,335 shares across four notes.
    const plan = planConversion(notes(3_000_000, 7_000_000, 1_501_250, 2_502_085), 7_001_667n)!;
    const taken = plan.reduce(
      (sum, step) => sum + (step.take ?? step.spend.reduce((all, leaf) => all + [3_000_000n, 7_000_000n, 1_501_250n, 2_502_085n][leaf], 0n)),
      0n
    );
    assert.equal(taken, 7_001_667n);
  });

  it("the whole balance, across more than two notes", () => {
    assert.deepEqual(planConversion(notes(50, 30, 20), 100n), [{ spend: [0, 1] }, { spend: [2] }]);
  });

  it("refuses what the notes don't cover, and nothing at all", () => {
    assert.isNull(planConversion(notes(50, 30), 81n));
    assert.isNull(planConversion(notes(50), 0n));
  });

  it("ignores the worth-nothing notes every operation leaves behind", () => {
    assert.deepEqual(planConversion(notes(0, 40), 40n), [{ spend: [1] }]);
  });
});

describe("the shares a typed withdrawal amount needs", () => {
  const rate = (VAULT_RATE_SCALE * 10_385n) / 10_000n + 7n;

  it("pays at least the amount, with the fewest shares that do", () => {
    for (const wanted of [1n, 999n, 1_000_000n, 123_456_789n]) {
      const shares = inputFor(wanted, rate);
      assert.isAtLeast(Number(convertAt(shares, rate)), Number(wanted));
      assert.isBelow(Number(convertAt(shares - 1n, rate)), Number(wanted));
    }
  });

  it("asks for exactly a position's shares when the amount is all it pays", () => {
    const position = 5_000_003n;
    assert.equal(inputFor(convertAt(position, rate), rate) <= position, true);
  });

  it("is nothing for nothing", () => {
    assert.equal(inputFor(0n, rate), 0n);
  });
});

describe("the Pools page mid-split: holdings shown as they will settle", () => {
  // 1 share = 1 unit, no fees, so the rest's worth is its amount.
  const vault = { vaultId: 2, totalShares: 1_000n, deployed: 1_000n, withdrawFeeBps: 0 } as any;
  const note = (leafIndex: number, type: number, amount: number, spent = false) => ({ leafIndex, type, amount: String(amount), spent });

  it("★ a 0.25 deposit from a 0.5 note shows 0.25 of shares and the rest back in the balance, not 0.5 of shares", () => {
    // Leaf 4 (0.5 of value) was spent; leaves 9 and 10 are its kept and rest share notes.
    const notes = [note(4, 0, 500, true), note(9, 2, 250), note(10, 2, 249)];
    const held = settledHoldings(notes, { vaultId: 2, direction: "allocate", type: 2, amount: 249n, newerThan: 4 }, vault);
    assert.deepEqual([...held.skip], [10]);
    assert.equal(held.balanceExtra, 249n);
    assert.equal(held.sharesExtra, 0n);
  });

  it("a withdrawal's rest counts as shares again, not balance", () => {
    const notes = [note(9, 0, 300), note(10, 0, 200)];
    const held = settledHoldings(notes, { vaultId: 2, direction: "redeem", type: 0, amount: 200n, newerThan: 8 }, vault);
    assert.deepEqual([...held.skip], [10]);
    assert.equal(held.sharesExtra, 200n);
    assert.equal(held.balanceExtra, 0n);
  });

  it("leaves the notes alone before the rest is scanned, once it has gone back, and for an older note of the same amount", () => {
    const rest = { vaultId: 2, direction: "allocate" as const, type: 2, amount: 249n, newerThan: 4 };
    assert.equal(settledHoldings([note(9, 2, 250)], rest, vault).skip.size, 0, "not scanned yet");
    assert.equal(settledHoldings([note(9, 2, 250), note(10, 2, 249, true)], rest, vault).skip.size, 0, "already returned");
    assert.equal(settledHoldings([note(3, 2, 249)], rest, vault).skip.size, 0, "a share note you already held");
    assert.equal(settledHoldings([note(10, 2, 249)], null, vault).skip.size, 0, "nothing in flight");
  });
});
