import { assert } from "chai";
import { RECENT_SHIELD_MS, pairingShield, rememberShield } from "../app/src/pool/recent_shields";

function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
}

describe("recent shields", () => {
  const now = 1_800_000_000_000;
  const tenUsdc = 10_000_000n;

  it("pairs a send of the same amount, or within 5%", () => {
    const storage = memoryStorage();
    rememberShield({ owner: "alice", assetId: 2, amount: tenUsdc, at: now - 60_000 }, storage);
    assert.equal(pairingShield("alice", 2, tenUsdc, now, storage)?.amount, tenUsdc);
    assert.isNotNull(pairingShield("alice", 2, 9_500_000n, now, storage));
    assert.isNotNull(pairingShield("alice", 2, 10_500_000n, now, storage));
    assert.isNull(pairingShield("alice", 2, 9_400_000n, now, storage));
    assert.isNull(pairingShield("alice", 2, 5_000_000n, now, storage));
  });

  it("never matches another wallet or another asset", () => {
    const storage = memoryStorage();
    rememberShield({ owner: "alice", assetId: 2, amount: tenUsdc, at: now }, storage);
    assert.isNull(pairingShield("bob", 2, tenUsdc, now, storage));
    assert.isNull(pairingShield("alice", 3, tenUsdc, now, storage));
  });

  it("stops warning after a day, and drops what has expired", () => {
    const storage = memoryStorage();
    rememberShield({ owner: "alice", assetId: 2, amount: tenUsdc, at: now - RECENT_SHIELD_MS }, storage);
    assert.isNull(pairingShield("alice", 2, tenUsdc, now, storage));
    rememberShield({ owner: "alice", assetId: 2, amount: 1_000_000n, at: now }, storage);
    assert.lengthOf(JSON.parse(storage.getItem("zcrypt.recent-shields.v1")!), 1);
  });

  it("returns the latest of several matches", () => {
    const storage = memoryStorage();
    rememberShield({ owner: "alice", assetId: 2, amount: tenUsdc, at: now - 3_600_000 }, storage);
    rememberShield({ owner: "alice", assetId: 2, amount: tenUsdc, at: now - 60_000 }, storage);
    assert.equal(pairingShield("alice", 2, tenUsdc, now, storage)?.at, now - 60_000);
  });

  it("is quiet without storage", () => {
    rememberShield({ owner: "alice", assetId: 2, amount: tenUsdc, at: now }, null);
    assert.isNull(pairingShield("alice", 2, tenUsdc, now, null));
  });
});
