// The deposit confirmation rule across NU7's change from 75 s to 25 s blocks.

import { assert } from "chai";
import { blockSecondsAt, confirmationRule } from "../federation/confirmations";

describe("deposit confirmations across NU7", () => {
  const NU7 = { nu7ActivationHeight: 3_000_000 };
  const UNSCHEDULED = { nu7ActivationHeight: null };

  it("keeps the configured count while NU7 has no height", () => {
    assert.deepEqual(confirmationRule(10, null, UNSCHEDULED), { confirmations: 10, blockSeconds: 75 });
    assert.deepEqual(confirmationRule(10, 9_999_999, UNSCHEDULED), { confirmations: 10, blockSeconds: 75 });
  });

  it("switches to 25 s blocks covering the same time once the next block is NU7's", () => {
    assert.deepEqual(confirmationRule(10, 2_999_998, NU7), { confirmations: 10, blockSeconds: 75 });
    assert.deepEqual(confirmationRule(10, 2_999_999, NU7), { confirmations: 30, blockSeconds: 25 });
    assert.deepEqual(confirmationRule(3, 3_100_000, NU7), { confirmations: 9, blockSeconds: 25 });
  });

  it("assumes NU7's spacing when the tip is unknown, which only ever asks for more", () => {
    assert.deepEqual(confirmationRule(10, null, NU7), { confirmations: 30, blockSeconds: 25 });
  });

  it("never lets a deposit straddling activation wait less than the target", () => {
    for (let before = 0; before <= 10; before++) {
      const rule = confirmationRule(10, NU7.nu7ActivationHeight, NU7);
      const after = Math.max(0, rule.confirmations - before);
      const waited = before * 75 + after * 25;
      assert.isAtLeast(waited, 750, `${before} blocks before activation`);
    }
  });

  it("dates each block by its own height", () => {
    assert.equal(blockSecondsAt(2_999_999, NU7), 75);
    assert.equal(blockSecondsAt(3_000_000, NU7), 25);
    assert.equal(blockSecondsAt(3_000_000, UNSCHEDULED), 75);
  });

  it("refuses a count that isn't a whole number of blocks", () => {
    assert.throws(() => confirmationRule(0, null, UNSCHEDULED), /MIN_CONFIRMATIONS/);
    assert.throws(() => confirmationRule(2.5, null, UNSCHEDULED), /MIN_CONFIRMATIONS/);
  });
});
