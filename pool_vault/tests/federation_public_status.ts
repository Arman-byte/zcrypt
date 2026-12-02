import { assert } from "chai";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { PUBLIC_STATUS_VERSION, buildPublicStatus, readPublicStatus, writePublicStatus } from "../federation/public_status";

const NOW = 1_800_000_000;
const ZEC = 100_000_000n;

const status = (overrides: Partial<Parameters<typeof buildPublicStatus>[0]> = {}) =>
  buildPublicStatus({
    nowSeconds: NOW,
    zcashDepositAddress: "u1federation",
    minConfirmations: 10,
    blockSeconds: 75,
    feeGraceMs: 600_000,
    level: { entryBps: 75, exitBps: -25 },
    solanaBalanceZat: 30n * ZEC,
    zcashStockZat: 23n * ZEC + 45_000_000n,
    zcashBucketZat: 10n * ZEC,
    zcashCeilingZat: 100n * ZEC,
    ...overrides,
  });

describe("federation: public status", () => {
  it("publishes where to deposit and the current fees — and no note sizes, since a note is any amount", () => {
    const published = status();
    assert.deepInclude(published, {
      version: PUBLIC_STATUS_VERSION,
      updatedAt: NOW,
      zcashDepositAddress: "u1federation",
      minConfirmations: 10,
      blockSeconds: 75,
      feeGraceSeconds: 600,
      exit: { feeBps: -25 },
    });
    assert.deepEqual(published.entry, { feeBps: 75 });
    assert.equal(PUBLIC_STATUS_VERSION, 3, "a reader built for the tier amounts must not read this format");
  });

  it("publishes the Solana stock exactly, since it's on-chain, and the Zcash stock only coarsely", () => {
    assert.deepEqual(status().stock, { solanaZat: "3000000000", zcashAtLeastZat: "2000000000" });
    assert.equal(status({ zcashStockZat: 9n * ZEC }).stock.zcashAtLeastZat, "0", "below one bucket reads as zero");
    assert.equal(status({ zcashStockZat: 1_234n * ZEC }).stock.zcashAtLeastZat, "10000000000", "capped at the ceiling");
    assert.throws(() => status({ zcashBucketZat: 0n }), /bucket must be positive/);
  });

  it("reads a fresh status back, and nothing from a missing, broken, foreign or stale file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "federation-status-"));
    const file = path.join(dir, "status.json");
    const fresh = { maxAgeSeconds: 300, nowSeconds: NOW + 300 };

    assert.isNull(readPublicStatus(file, fresh), "missing");
    writePublicStatus(file, status());
    assert.deepEqual(readPublicStatus(file, fresh), status());
    assert.isNull(readPublicStatus(file, { maxAgeSeconds: 300, nowSeconds: NOW + 301 }), "stale: the federation stopped updating it");

    writeFileSync(file, "{ not json");
    assert.isNull(readPublicStatus(file, fresh), "broken");
    writeFileSync(file, JSON.stringify({ ...status(), version: PUBLIC_STATUS_VERSION + 1 }));
    assert.isNull(readPublicStatus(file, fresh), "a format this reader doesn't know");
  });
});
