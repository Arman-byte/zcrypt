import { assert } from "chai";
import { PublicMove, amountKind, crowdOf } from "../scripts/privacy_audit";
import { COMMON_SIZES, commonSizeAtLeast, commonSizeUnits } from "../scripts/common_sizes";
import { amountBeforeFee } from "../scripts/pool_fees";
import { noteAfterEntryFee } from "../federation/fees";

const ZEC = 100_000_000n;
const SIZES = [ZEC / 10n, ZEC / 2n, ZEC];
const FEE = 10_000n;

describe("privacy audit", () => {
  it("★ tells a common amount from one of a kind", () => {
    assert.equal(amountKind(ZEC / 10n, SIZES, FEE), "common");
    assert.equal(amountKind(-(ZEC / 2n), SIZES, FEE), "common", "the direction doesn't matter");
    assert.equal(amountKind(ZEC / 10n + FEE, SIZES, FEE), "common+fee", "an exit at a common size, plus the published fee");
    // A 0.1 ZEC deposit with 0.75% taken out of it: the amount that gave the playground's depositor away.
    assert.equal(amountKind(9_925_000n, SIZES, FEE), "odd");
  });

  it("★ counts the crowd an amount hides in: same asset, same direction, same amount", () => {
    const move = (signature: string, delta: bigint, time: number, asset = "ZEC"): PublicMove => ({ asset, delta, time, signature });
    const mine = move("mine", 9_925_000n, 1_000);
    const all = [
      mine,
      move("a", 9_925_000n, 5_000), // same amount, much later
      move("b", 40_000_000n, 1_100), // different amount, close in time
      move("c", -9_925_000n, 1_050), // same size but leaving: a different crowd
      move("d", 9_925_000n, 1_020, "SOL"), // another asset
    ];
    assert.deepEqual(crowdOf(mine, all, 600), { sameAmount: 1, nearby: 1 });
    assert.deepEqual(crowdOf(mine, [mine], 600), { sameAmount: 0, nearby: 0 }, "alone: unique, and nobody near");
    assert.deepEqual(crowdOf({ ...mine, time: null }, all, 600), { sameAmount: 1, nearby: 0 }, "no block time, no timing crowd");
  });

  it("★ a deposit quoted with the fee on top lands on exactly the common size it asked for", () => {
    // noteAfterEntryFee is the rule the federation funds by; the app and CLI send amountBeforeFee.
    const noteFor = noteAfterEntryFee;
    for (const bps of [0, 1, 25, 50, 75, 100, 150, 300]) {
      for (const size of commonSizeUnits("ZEC", 8)) {
        assert.equal(noteFor(amountBeforeFee(size, bps), bps), size, `${size} zat at ${bps} bps`);
      }
    }
    assert.deepEqual(COMMON_SIZES.ZEC, ["0.01", "0.05", "0.1", "0.5", "1"], "the sizes this checks are the ones the app offers");
  });

  it("buys the relayer's float at the smallest common size that is big enough", () => {
    const sizes = commonSizeUnits("ZEC", 8);
    assert.equal(commonSizeAtLeast(sizes, 40_000_000n), 50_000_000n, "four steps of 0.1 → a 0.5 note");
    assert.equal(commonSizeAtLeast(sizes, 50_000_000n), 50_000_000n, "already common");
    assert.equal(commonSizeAtLeast(sizes, 200_000_000n), 200_000_000n, "nothing that large: the value itself");
    assert.equal(commonSizeAtLeast([], 7n), 7n);
  });
});
