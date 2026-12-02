import { assert } from "chai";
import { groupDigits, invertPrice, priceDecimal, tokenUnits } from "../app/src/ui/format";
import { PUBLIC_STATUS_VERSION, buildPublicStatus, MarketSnapshot } from "../federation/public_status";

const market = (overrides: Partial<MarketSnapshot> = {}): MarketSnapshot => ({
  venue: "Orca",
  address: "GTHKH8s82ZR8GTSFZ1dUu6wfdxhy59wpMShxzG5zjiPm",
  base: { symbol: "ZEC", mint: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS", decimals: 8 },
  quote: { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  price: "1483.92669925",
  feeBps: 16,
  baseReserve: "97042111604",
  quoteReserve: "1369582140000",
  ...overrides,
});

describe("what the federation publishes about the markets", () => {
  const built = (markets?: MarketSnapshot[]) =>
    buildPublicStatus({
      nowSeconds: 1_000,
      zcashDepositAddress: "u1example",
      minConfirmations: 3,
      blockSeconds: 75,
      feeGraceMs: 60_000,
      level: { entryBps: 75, exitBps: 25 } as never,
      solanaBalanceZat: 0n,
      zcashStockZat: 0n,
      zcashBucketZat: 1n,
      zcashCeilingZat: 1n,
      markets,
    });

  it("carries the pools when there are any", () => {
    const status = built([market()]);
    assert.equal(status.markets?.length, 1);
    assert.equal(status.markets?.[0].base.symbol, "ZEC");
  });

  it("leaves the field out entirely when there are none", () => {
    assert.notProperty(built([]), "markets");
    assert.notProperty(built(undefined), "markets");
  });

  it("is a new status version, so an old published file is not read as this one", () => {
    assert.equal(PUBLIC_STATUS_VERSION, 3);
    assert.equal(built().version, 3);
  });
});

describe("showing a published price", () => {
  it("keeps two places on a price above one, and groups the thousands", () => {
    assert.equal(priceDecimal("1483.92669925"), "1,483.92");
    assert.equal(priceDecimal("117.27187877"), "117.27");
    assert.equal(priceDecimal("12.66161984"), "12.66");
  });

  it("gets past the leading zeros on a small one", () => {
    assert.equal(priceDecimal("0.07890026"), "0.0789");
    assert.equal(priceDecimal("0.00067385"), "0.0006738");
    assert.equal(priceDecimal("0.00852700"), "0.008527");
  });

  it("drops a fraction that is all zeros rather than printing a bare point", () => {
    assert.equal(priceDecimal("1500.00000000"), "1,500");
    assert.equal(priceDecimal("7"), "7");
  });

  it("inverts a price without going through a float", () => {
    assert.equal(priceDecimal(invertPrice("1483.92669925")), "0.0006738");
    assert.equal(priceDecimal(invertPrice("0.07890026")), "12.67");
    assert.equal(priceDecimal(invertPrice("117.27187877")), "0.008527");
  });

  it("round-trips: inverting twice lands back on the price, to the digits shown", () => {
    for (const price of ["1483.92669925", "0.07890026", "12.66161984", "117.27187877"]) {
      assert.equal(priceDecimal(invertPrice(invertPrice(price))), priceDecimal(price));
    }
  });

  it("keeps enough places for the reciprocal of a big round price", () => {
    assert.equal(priceDecimal(invertPrice("12000.5")), "0.00008332");
  });

  it("refuses to divide by zero", () => {
    assert.equal(invertPrice("0.00000000"), "0");
    assert.equal(invertPrice("0"), "0");
  });
});

describe("showing pool depth", () => {
  it("turns base units into whole tokens at each side's own decimals", () => {
    assert.equal(tokenUnits("97042111604", 8), "970.42");
    assert.equal(tokenUnits("1369582140000", 6), "1,369,582.14");
    assert.equal(tokenUnits("83120900000000", 9), "83,120.90");
  });

  it("says nothing rather than zero when a venue doesn't publish it", () => {
    assert.equal(tokenUnits(null, 8), "—");
  });

  it("keeps the cents column even when there are none", () => {
    assert.equal(tokenUnits("100000000", 8), "1.00");
    assert.equal(tokenUnits("0", 8), "0.00");
  });

  it("groups digits the same way everywhere", () => {
    assert.equal(groupDigits("1234567"), "1,234,567");
    assert.equal(groupDigits("100"), "100");
    assert.equal(groupDigits("0"), "0");
  });
});
