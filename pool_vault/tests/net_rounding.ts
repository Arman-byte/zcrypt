import { assert } from "chai";
import { randomInt } from "crypto";
import { carryAfter, coverForWindow, ditherRound, planCover } from "../federation/net_rounding";

const Q = 100_000_000n; // 1 ZEC
const SCALE = 1_000_000_000_000n;

describe("net rounding: the published net", () => {
  it("lands on a multiple of the step, down or up", () => {
    assert.equal(ditherRound(250_000_000n, Q, () => 0), 300_000_000n, "a draw under the fraction rounds up");
    assert.equal(ditherRound(250_000_000n, Q, () => 60_000_000), 200_000_000n, "a draw over it rounds down");
    assert.equal(ditherRound(-50_000_000n, Q, () => 0), 0n, "negative nets round the same way");
    assert.equal(ditherRound(-50_000_000n, Q, () => 99_999_999), -Q);
    assert.equal(ditherRound(3n * Q, Q, () => 0), 3n * Q, "a multiple stays put");
  });

  it("rounds without bias, so the relayer's holdings don't drift", () => {
    let up = 0;
    for (let i = 0; i < 4_000; i++) if (ditherRound(25_000_000n, Q, randomInt) === Q) up++;
    assert.approximately(up / 4_000, 0.25, 0.03);
  });

  it("★ a lone 0.5 ZEC allocation shows as 0 or 1 ZEC, and the rest rides the carry", () => {
    for (const draw of [0, 99_999_999]) {
      const { target, cover } = coverForWindow({ usersNet: 50_000_000n, carry: 0n, step: Q, random: () => draw });
      assert.include([0n, Q], target);
      assert.equal(cover, target - 50_000_000n, "the relayer supplies the difference");
      const carry = carryAfter({ carry: 0n, relayerNet: cover });
      assert.equal(carry, 50_000_000n - target, "what the chain didn't show is carried, not lost");
    }
  });

  it("★ over any run of windows the net stays on the grid and the carry within a step", () => {
    let carry = 0n;
    let usersTotal = 0n;
    let publishedTotal = 0n;
    for (let window = 0; window < 2_000; window++) {
      const usersNet = BigInt(randomInt(-300_000_000, 300_000_000));
      const { target, cover } = coverForWindow({ usersNet, carry, step: Q, random: randomInt });
      assert.equal(target % Q, 0n);
      carry = carryAfter({ carry, relayerNet: cover });
      assert.isBelow(Number(carry < 0n ? -carry : carry), Number(Q));
      usersTotal += usersNet;
      publishedTotal += target;
    }
    assert.equal(publishedTotal + carry, usersTotal, "every unit a user moved is published eventually, or carried");
  });

  it("keeps a bootstrap on the grid and out of the carry", () => {
    const { target, cover } = coverForWindow({ usersNet: 0n, carry: 0n, step: Q, bootstrap: 2n * Q, random: () => 0 });
    assert.equal(target, 2n * Q);
    assert.equal(carryAfter({ carry: 0n, relayerNet: cover, bootstrap: 2n * Q }), 0n);
  });
});

describe("net rounding: the relayer's conversions", () => {
  // A vault a little above one share per unit, with a 10 bps withdraw fee.
  const allocateRate = (SCALE * 1_000n) / 1_030n;
  const redeemRate = (SCALE * 1_030n * 9_990n) / (1_000n * 10_000n);
  const value = (amount: bigint, leafIndex: number) => ({ leafIndex, amount });

  it("allocates a whole note when one is exactly the cover", () => {
    const plan = planCover({ cover: 40_000_000n, valueNotes: [value(40_000_000n, 3)], shareNotes: [], allocateRate, redeemRate })!;
    assert.deepEqual(plan.first, { direction: "allocate", spend: [3] });
    assert.isUndefined(plan.second);
    assert.equal(plan.net, 40_000_000n);
  });

  it("★ allocates part of a note by converting the rest straight back, to within a unit or two", () => {
    const cover = 37_123_457n;
    const plan = planCover({ cover, valueNotes: [value(200_000_000n, 1), value(80_000_000n, 2)], shareNotes: [], allocateRate, redeemRate })!;
    assert.deepEqual(plan.first.spend, [2], "the smallest note that covers it");
    assert.equal(plan.second?.direction, "redeem");
    assert.isAtMost(Number(plan.net > cover ? plan.net - cover : cover - plan.net), 2);
  });

  it("★ redeems exactly the cover's value and allocates the rest back", () => {
    const plan = planCover({ cover: -25_000_001n, valueNotes: [], shareNotes: [value(60_000_000n, 7)], allocateRate, redeemRate })!;
    assert.equal(plan.first.direction, "redeem");
    assert.equal(plan.first.split, 25_000_001n, "exactly the cover leaves as value");
    assert.equal(plan.second?.direction, "allocate");
    assert.equal(plan.net, -25_000_001n);
  });

  it("says so when the float can't pay for it", () => {
    assert.isNull(planCover({ cover: 5n * Q, valueNotes: [value(Q, 1)], shareNotes: [], allocateRate, redeemRate }));
    assert.isNull(planCover({ cover: -Q, valueNotes: [], shareNotes: [], allocateRate, redeemRate }));
    assert.isNull(planCover({ cover: 0n, valueNotes: [value(Q, 1)], shareNotes: [], allocateRate, redeemRate }));
  });

  describe("in a vault with no shares yet (redeem rate 0)", () => {
    // A fresh vault: one share per unit going in, and nothing to redeem.
    const fresh = { allocateRate: SCALE, redeemRate: 0n, step: Q };

    it("★ never plans a redemption — the circuit refuses a zero rate", () => {
      const plan = planCover({ cover: 2n * Q, valueNotes: [value(4n * Q, 5)], shareNotes: [], ...fresh })!;
      assert.deepEqual(plan.first, { direction: "allocate", spend: [5] }, "the whole note, no split");
      assert.isUndefined(plan.second);
      assert.equal(plan.net, 4n * Q);
      assert.equal(plan.extra, 2n * Q, "whole steps past the cover, counted as the relayer's own");
    });

    it("allocates only notes whose excess is whole steps, so the net stays on the grid", () => {
      const cover = Q + 37n;
      const plan = planCover({ cover, valueNotes: [value(4n * Q, 1), value(2n * Q + 37n, 2)], shareNotes: [], ...fresh })!;
      assert.deepEqual(plan.first.spend, [2]);
      assert.equal(plan.extra, Q);
      assert.equal((plan.net - cover) % Q, 0n);
    });

    it("has no plan when no note lines up, or nothing can go out", () => {
      assert.isNull(planCover({ cover: Q + 37n, valueNotes: [value(4n * Q, 1)], shareNotes: [], ...fresh }));
      assert.isNull(planCover({ cover: -Q, valueNotes: [], shareNotes: [value(4n * Q, 1)], ...fresh }));
      assert.isNull(planCover({ cover: 2n * Q, valueNotes: [value(4n * Q, 1)], shareNotes: [], allocateRate: SCALE, redeemRate: 0n }), "no step, no plan");
    });
  });
});
