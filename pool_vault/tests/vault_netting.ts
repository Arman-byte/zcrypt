// Netting a vault's window from its operations' intents — logic only.

import { assert } from "chai";
import { randomBytes } from "crypto";

import { poseidonN } from "../scripts/join_split";
import {
  RATE_SCALE,
  VaultOpToNet,
  decodeVaultOpIntent,
  encodeVaultOpIntent,
  netKeepsPrice,
  netWindow,
  openVaultOp,
} from "../federation/vault_netting";

const VAULT = 7;
const salt = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));

/// The program's two rates for a pair (liquidity_vault / state.rs).
const allocateRate = (s: bigint, d: bigint) => (s === 0n || d === 0n ? RATE_SCALE : (s * RATE_SCALE) / d);
const redeemRate = (s: bigint, d: bigint) => (d * RATE_SCALE) / s;

/// An operation exactly as the circuit would allow it.
async function op(kind: "allocate" | "redeem", amountIn: bigint, rate: bigint): Promise<VaultOpToNet> {
  const intent = { sumIn: amountIn, sumOut: (amountIn * rate) / RATE_SCALE, salt: salt() };
  return {
    inType: kind === "allocate" ? 0 : VAULT,
    outType: kind === "allocate" ? VAULT : 0,
    rate,
    amountDigest: await poseidonN(intent.sumIn, intent.sumOut, intent.salt),
    intent,
  };
}

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (err) {
    assert.match(String(err), pattern);
    return;
  }
  assert.fail(`expected a refusal matching ${pattern}`);
}

describe("vault netting", () => {
  it("an intent survives the round trip through its 240 bytes", () => {
    const intent = { sumIn: 40_000n, sumOut: 39_999n, salt: salt() };
    const bytes = encodeVaultOpIntent(intent);
    assert.equal(bytes.length, 240, "the same size as every other join-split intent");
    assert.deepEqual(decodeVaultOpIntent(bytes), intent);
  });

  it("a spend's intent is never read as a vault operation's", () => {
    const spend = Buffer.alloc(240);
    spend[0] = 3; // OpAction.Internal
    assert.throws(() => decodeVaultOpIntent(spend), /not a vault operation/);
  });

  it("★ refuses an intent that under-reports what the proof converted", async () => {
    // The attack the digest exists for: allocate 40,000, tell the aggregator 10.
    const honest = await op("allocate", 40_000n, RATE_SCALE);
    const lying = { ...honest, intent: { ...honest.intent, sumIn: 10n, sumOut: 10n } };
    await rejects(openVaultOp(VAULT, lying), /don't open/);
    // And the honest one opens.
    assert.deepEqual(await openVaultOp(VAULT, honest), { direction: "allocate", value: 40_000n, shares: 40_000n });
  });

  it("refuses the right sums under a salt that isn't the proof's", async () => {
    const honest = await op("allocate", 40_000n, RATE_SCALE);
    await rejects(openVaultOp(VAULT, { ...honest, intent: { ...honest.intent, salt: salt() } }), /don't open/);
  });

  it("refuses a conversion this vault doesn't offer", async () => {
    const other = { ...(await op("allocate", 5n, RATE_SCALE)), outType: 8 };
    await rejects(openVaultOp(VAULT, other), /this vault offers/);
  });

  it("★ a mixed window at awkward prices always nets to something the program accepts", async () => {
    for (let trial = 0; trial < 40; trial++) {
      const shares = BigInt(1 + Math.floor(Math.random() * 1e9));
      const deployed = BigInt(1 + Math.floor(Math.random() * 1e9));
      const vault = { totalShares: shares, deployed };
      const ops: VaultOpToNet[] = [];
      let burnable = shares;
      for (let i = 0; i < 6; i++) {
        if (Math.random() < 0.5) {
          ops.push(await op("allocate", BigInt(1 + Math.floor(Math.random() * 1e8)), allocateRate(shares, deployed)));
        } else if (burnable > 1n) {
          const burn = 1n + BigInt(Math.floor(Math.random() * Number(burnable - 1n)));
          burnable -= burn;
          ops.push(await op("redeem", burn, redeemRate(shares, deployed)));
        }
      }
      const net = await netWindow(VAULT, vault, ops);
      assert.isTrue(netKeepsPrice(vault, net.netValue, net.netShares), `trial ${trial}`);
    }
  });

  it("refuses to net operations proved against a different pair", async () => {
    const stale = await op("allocate", 1_000n, RATE_SCALE);
    await rejects(netWindow(VAULT, { totalShares: 1_000n, deployed: 2_000n }, [stale]), /lower the share price/);
  });

  it("the check is the program's: dilution refused, a price rise allowed", () => {
    const vault = { totalShares: 1_000n, deployed: 1_250n };
    assert.isFalse(netKeepsPrice(vault, 1_250n, 1_001n));
    assert.isFalse(netKeepsPrice(vault, -1_251n, -1_000n));
    assert.isTrue(netKeepsPrice(vault, 1_250n, 1_000n));
    assert.isTrue(netKeepsPrice(vault, -1_249n, -1_000n));
  });
});
