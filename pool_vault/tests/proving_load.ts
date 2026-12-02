import { assert } from "chai";

import {
  PROVING_SHARE_WARN,
  describeProvingLoad,
  measureProofMs,
  provingLanes,
  provingLoad,
} from "../federation/proving_load";

// A round number near what an M1 measures (1.3 s).
const PROOF_MS = 1_200;

describe("proving load: decoy proofs per window", () => {
  it("lists covered assets and vaults, k proofs a window each", () => {
    const lanes = provingLanes({ coveredAssets: [40], vaults: [1, 2], opsPerWindow: 2, windowMs: 60_000 });
    assert.deepEqual(
      lanes.map((l) => [l.kind, l.id, l.proofsPerWindow]),
      [
        ["asset", 40, 2],
        ["vault", 1, 2],
        ["vault", 2, 2],
      ]
    );
  });

  it("counts k proofs a window per lane, whatever the traffic", () => {
    const load = provingLoad(provingLanes({ coveredAssets: [40], vaults: [1], opsPerWindow: 2, windowMs: 30_000 }), PROOF_MS);
    assert.equal(load.perMinute, 8);
    // (2·1200 + 2·1200) / 30000
    assert.closeTo(load.share, 0.16, 1e-9);
  });

  it("halves when the window doubles", () => {
    const lanes = (windowMs: number) => provingLanes({ coveredAssets: [40], vaults: [1, 2, 3], opsPerWindow: 2, windowMs });
    assert.closeTo(provingLoad(lanes(60_000), PROOF_MS).share * 2, provingLoad(lanes(30_000), PROOF_MS).share, 1e-9);
  });

  it("says how many more vaults fit under the warning line", () => {
    // Each vault: 2·1200/60000 = 4%. Three covered assets: 12%. 70% leaves 58%: 14 vaults.
    const none = provingLoad(provingLanes({ coveredAssets: [40, 41, 42], vaults: [], opsPerWindow: 2, windowMs: 60_000 }), PROOF_MS);
    assert.equal(none.vaultHeadroom, 14);
    const four = provingLoad(provingLanes({ coveredAssets: [40, 41, 42], vaults: [1, 2, 3, 4], opsPerWindow: 2, windowMs: 60_000 }), PROOF_MS);
    assert.equal(four.vaultHeadroom, 10);
  });

  it("has no headroom once over the line", () => {
    const load = provingLoad(provingLanes({ coveredAssets: [], vaults: [1, 2, 3, 4, 5, 6, 7, 8], opsPerWindow: 2, windowMs: 15_000 }), PROOF_MS);
    assert.isAbove(load.share, PROVING_SHARE_WARN);
    assert.equal(load.vaultHeadroom, 0);
  });

  it("warns past the warning line and says windows will skip past the skip line", () => {
    const at = (vaults: number) =>
      describeProvingLoad(provingLanes({ coveredAssets: [], vaults: [...Array(vaults).keys()], opsPerWindow: 2, windowMs: 24_000 }), PROOF_MS);
    // Each vault: 2400/24000 = 10%.
    assert.equal(at(7).level, "ok");
    assert.match(at(7).line, /room for about 0 more vault/);
    assert.equal(at(8).level, "warn");
    assert.equal(at(10).level, "skips");
    assert.match(at(10).line, /Windows will be skipped/);
  });

  it("the playground's rates carry its four vaults on an M1", () => {
    // 60 s windows, k = 2, two covered assets (SOL, USDC) and four vaults.
    const lanes = provingLanes({ coveredAssets: [41, 42], vaults: [1, 2, 3, 4], opsPerWindow: 2, windowMs: 60_000 });
    assert.isBelow(provingLoad(lanes, 1_300).share, PROVING_SHARE_WARN);
  });

  it("times a real typed join-split proof", async () => {
    assert.isAbove(await measureProofMs(1), 0);
  });
});
