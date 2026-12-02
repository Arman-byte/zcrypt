import { assert } from "chai";
import { PowPolicy, leadingZeroBits, powProblem, solvePow } from "../federation/request_pow";

const policy: PowPolicy = { difficultyBits: 16, bucketSeconds: 60 };
/// Exactly on a bucket boundary, so neighbouring buckets are ±60 s.
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

describe("relayer proof-of-work stamps", () => {
  it("counts leading zero bits", () => {
    assert.equal(leadingZeroBits(Buffer.from([0x80])), 0);
    assert.equal(leadingZeroBits(Buffer.from([0x01])), 7);
    assert.equal(leadingZeroBits(Buffer.from([0x00, 0x0f])), 12);
    assert.equal(leadingZeroBits(Buffer.from([0x00, 0x00])), 16);
  });

  it("accepts a stamp solved for exactly this body", () => {
    const body = JSON.stringify({ assetId: 40, fee: "5000" });
    assert.isNull(powProblem(solvePow(body, policy, NOW), Buffer.from(body), policy, NOW));
  });

  it("refuses a stamp paid for a different request", () => {
    // Otherwise one solved stamp would pay for unlimited distinct requests.
    const stamp = solvePow(JSON.stringify({ assetId: 40 }), policy, NOW);
    assert.include(powProblem(stamp, Buffer.from(JSON.stringify({ assetId: 41 })), policy, NOW), "insufficient");
  });

  it("accepts neighbouring time buckets and refuses older or future ones", () => {
    const body = Buffer.from("{}");
    assert.isNull(powProblem(solvePow(body, policy, NOW - MINUTE), body, policy, NOW), "a slow client or a drifting clock");
    assert.isNull(powProblem(solvePow(body, policy, NOW + MINUTE), body, policy, NOW));
    assert.include(powProblem(solvePow(body, policy, NOW - 2 * MINUTE), body, policy, NOW), "expired");
    assert.include(powProblem(solvePow(body, policy, NOW + 2 * MINUTE), body, policy, NOW), "expired", "stamps can't be stockpiled");
  });

  it("rejects missing and malformed stamps, and checks nothing when disabled", () => {
    const body = Buffer.from("{}");
    assert.include(powProblem(undefined, body, policy, NOW), "missing");
    assert.include(powProblem("abc", body, policy, NOW), "malformed");
    assert.include(powProblem("30000000.-1", body, policy, NOW), "malformed");
    assert.include(powProblem(`30000000.${"9".repeat(21)}`, body, policy, NOW), "malformed");
    assert.isNull(powProblem(undefined, body, { difficultyBits: 0, bucketSeconds: 60 }, NOW));
  });
});
