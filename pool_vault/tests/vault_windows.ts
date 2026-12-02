// The federation's vault window boundary, against a fake chain — logic only.

import { assert } from "chai";
import { randomBytes } from "crypto";

import { poseidonN } from "../scripts/join_split";
import { FederationState } from "../federation/state";
import { RATE_SCALE, VaultOpToNet } from "../federation/vault_netting";
import {
  OpenVaultOp,
  VaultActions,
  VaultView,
  liquidityToReturn,
  runVaultWindows,
  splitForRange,
} from "../federation/vault_windows";

const VAULT = 7;
const salt = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));

async function allocation(value: bigint): Promise<VaultOpToNet> {
  const intent = { sumIn: value, sumOut: value, salt: salt() };
  return {
    inType: 0,
    outType: VAULT,
    rate: RATE_SCALE,
    amountDigest: await poseidonN(intent.sumIn, intent.sumOut, intent.salt),
    intent,
  };
}

/// A chain that does what the program would, and records what it was asked.
class FakeChain implements VaultActions {
  calls: string[] = [];
  failNetOnce = false;
  view: VaultView = {
    vaultId: VAULT,
    assetId: 40,
    totalShares: 0n,
    deployed: 0n,
    pendingOps: 0,
    sealed: false,
    netted: false,
    window: 0,
    hasPosition: false,
    undeployed: 0n,
    owedToPool: 0n,
    valuedAtMs: 0,
  };
  ops: OpenVaultOp[] = [];

  async liquidityVaults() {
    return [{ ...this.view }];
  }
  async openVaultOps() {
    return [...this.ops];
  }
  async sealVaultWindow() {
    assert.isFalse(this.view.sealed, "never seals twice");
    this.view.sealed = true;
    this.view.netted = false;
    this.calls.push("seal");
    return "seal";
  }
  async closeVaultOps(_: number, ops: OpenVaultOp[]) {
    assert.isTrue(this.view.sealed, "closes only a sealed window");
    this.ops = this.ops.filter((o) => !ops.some((c) => c.id === o.id));
    this.view.pendingOps -= ops.length;
    this.calls.push(`close ${ops.length}`);
    return ["close"];
  }
  async netVault(_: number, netValue: bigint, netShares: bigint) {
    if (this.failNetOnce) {
      this.failNetOnce = false;
      throw new Error("RPC dropped the net");
    }
    assert.isTrue(this.view.sealed);
    assert.isFalse(this.view.netted, "a window is netted once");
    assert.equal(this.view.pendingOps, 0, "every operation is closed first");
    this.view.totalShares += netShares;
    this.view.deployed += netValue;
    this.view.undeployed += netValue;
    this.view.window += 1;
    this.view.netted = true;
    this.calls.push(`net ${netValue}/${netShares}`);
    return "net";
  }
  async rebalanceVault() {
    this.calls.push("rebalance");
    const moved = this.view.undeployed !== 0n;
    this.view.undeployed = 0n;
    return moved ? ["rebalance"] : [];
  }
  async markVault() {
    assert.isTrue(this.view.sealed && this.view.netted, "the mark reopens a netted window, and only that");
    this.view.sealed = false;
    this.view.netted = false;
    this.view.valuedAtMs = clock;
    this.calls.push("mark");
    return "mark";
  }
}

let clock = 1_000_000;

describe("vault window boundaries (federation)", () => {
  const run = (chain: FakeChain, state: FederationState, log: string[] = []) =>
    runVaultWindows({ vaults: chain, state, windowMs: 60_000, now: () => clock, log: (m) => log.push(m) });

  it("waits for the window, then seals, nets, closes and marks — in that order", async () => {
    const chain = new FakeChain();
    chain.view.valuedAtMs = clock - 30_000;
    await run(chain, new FederationState());
    assert.deepEqual(chain.calls, [], "the window isn't due yet");

    chain.view.valuedAtMs = clock - 60_000;
    chain.ops = [
      { id: "a", payer: "p", op: await allocation(40_000n) },
      { id: "b", payer: "p", op: await allocation(2_500n) },
    ];
    chain.view.pendingOps = 2;
    const state = new FederationState();
    await run(chain, state);
    assert.deepEqual(chain.calls, ["seal", "close 2", "net 42500/42500", "mark"]);
    assert.isUndefined(state.vaultNet(VAULT, 0), "a finished window's saved net is dropped");
  });

  it("★ never seals when the relayer does, so the relayer's rounding is always last in the window", async () => {
    const chain = new FakeChain();
    chain.view.valuedAtMs = clock - 120_000;
    await runVaultWindows({ vaults: chain, state: new FederationState(), windowMs: 60_000, now: () => clock, relayerSeals: true });
    assert.deepEqual(chain.calls, [], "overdue, but the seal is the relayer's to make");

    chain.view.sealed = true; // the relayer sealed it
    await runVaultWindows({ vaults: chain, state: new FederationState(), windowMs: 60_000, now: () => clock, relayerSeals: true });
    assert.deepEqual(chain.calls, ["net 0/0", "mark"], "and a sealed window is netted and marked as before");
  });

  it("★ decides per vault: seals a vault the relayer doesn't round, waits for one it does", async () => {
    const rounded = new FakeChain();
    rounded.view.valuedAtMs = clock - 60_000;
    const exact = new FakeChain();
    exact.view.valuedAtMs = clock - 60_000;
    exact.view.assetId = 41;
    const onlyZec = (vault: VaultView) => vault.assetId === 40;
    await runVaultWindows({ vaults: rounded, state: new FederationState(), windowMs: 60_000, now: () => clock, relayerSeals: onlyZec });
    await runVaultWindows({ vaults: exact, state: new FederationState(), windowMs: 60_000, now: () => clock, relayerSeals: onlyZec });
    assert.deepEqual(rounded.calls, [], "the relayer rounds this one, so the seal is its");
    assert.deepEqual(exact.calls, ["seal", "net 0/0", "mark"], "nobody rounds this one, so it closes here as before");
  });

  it("★ reports a window the relayer should have sealed long ago, and still doesn't seal it", async () => {
    const chain = new FakeChain();
    const logs: string[] = [];
    const pass = () =>
      runVaultWindows({ vaults: chain, state: new FederationState(), windowMs: 60_000, now: () => clock, relayerSeals: true, log: (m) => logs.push(m) });
    chain.view.valuedAtMs = clock - 120_000;
    await pass();
    assert.isEmpty(logs, "two windows late is within what a busy relayer takes");
    chain.view.valuedAtMs = clock - 180_000;
    await pass();
    assert.lengthOf(logs, 1);
    assert.match(logs[0], /WARNING vault 7: window 0 is 180s old/);
    assert.deepEqual(chain.calls, [], "sealing here would publish the net exact");
  });

  it("★ a window with nobody in it still closes on schedule", async () => {
    // A boundary that only happened when someone allocated would say when.
    const chain = new FakeChain();
    await run(chain, new FederationState());
    assert.deepEqual(chain.calls, ["seal", "net 0/0", "mark"]);
  });

  it("★ finishes an interrupted boundary from the net it saved, not from the chain", async () => {
    // The records are closed — and their intents with them — but the net never landed.
    const chain = new FakeChain();
    chain.ops = [{ id: "a", payer: "p", op: await allocation(40_000n) }];
    chain.view.pendingOps = 1;
    chain.failNetOnce = true;
    const state = new FederationState();
    const log: string[] = [];
    await run(chain, state, log);
    assert.deepEqual(chain.calls, ["seal", "close 1"]);
    assert.match(log.join("\n"), /RPC dropped the net/);
    assert.equal(state.vaultNet(VAULT, 0)?.netValue, "40000", "the net was saved before anything closed");

    await run(chain, state);
    assert.deepEqual(chain.calls, ["seal", "close 1", "net 40000/40000", "mark"], "the retry nets what was saved");
    assert.isUndefined(state.vaultNet(VAULT, 0));
  });

  it("leaves a window sealed for a person when an operation can't be opened", async () => {
    const chain = new FakeChain();
    chain.ops = [
      { id: "a", payer: "p", op: await allocation(40_000n) },
      { id: "b", payer: "p", problem: "the intent's amounts don't open this operation's amount digest" },
    ];
    chain.view.pendingOps = 2;
    const log: string[] = [];
    await run(chain, new FederationState(), log);
    assert.deepEqual(chain.calls, ["seal"], "nothing is closed or netted");
    assert.match(log.join("\n"), /NEEDS REVIEW/);
  });

  it("moves the net only for a vault that holds a position", async () => {
    const chain = new FakeChain();
    chain.view.hasPosition = true;
    chain.ops = [{ id: "a", payer: "p", op: await allocation(1_000n) }];
    chain.view.pendingOps = 1;
    await run(chain, new FederationState());
    assert.deepEqual(chain.calls, ["seal", "close 1", "net 1000/1000", "rebalance", "mark"]);
  });

  it("★ marks LAST, after the move, so the next window's price includes what moving the net cost", async () => {
    const chain = new FakeChain();
    chain.view.hasPosition = true;
    chain.ops = [{ id: "a", payer: "p", op: await allocation(1_000n) }];
    chain.view.pendingOps = 1;
    await run(chain, new FederationState());
    assert.deepEqual(chain.calls, ["seal", "close 1", "net 1000/1000", "rebalance", "mark"]);
    assert.isFalse(chain.view.sealed, "and the mark reopened the window");
  });

  it("a boundary interrupted after the net resumes at the move and the mark, not netting twice", async () => {
    const chain = new FakeChain();
    chain.view.hasPosition = true;
    chain.ops = [{ id: "a", payer: "p", op: await allocation(1_000n) }];
    chain.view.pendingOps = 1;
    const markVault = chain.markVault.bind(chain);
    chain.markVault = async () => {
      throw new Error("RPC dropped the mark");
    };
    await run(chain, new FederationState());
    assert.isTrue(chain.view.sealed && chain.view.netted, "still sealed, already netted");

    chain.markVault = markVault;
    chain.calls = [];
    await run(chain, new FederationState());
    assert.deepEqual(chain.calls, ["rebalance", "mark"], "no second net");
    assert.isFalse(chain.view.sealed);
  });

  it("reopens the window even when the move can't be made yet", async () => {
    const chain = new FakeChain();
    chain.view.hasPosition = true;
    chain.rebalanceVault = async () => {
      chain.calls.push("rebalance");
      throw new Error("the pool has moved since the vault was marked");
    };
    const log: string[] = [];
    await run(chain, new FederationState(), log);
    assert.deepEqual(chain.calls, ["seal", "net 0/0", "rebalance", "mark"]);
    assert.isFalse(chain.view.sealed, "a vault a window behind beats a vault stuck sealed");
    assert.match(log.join("\n"), /couldn't move the net yet/);
  });
});

describe("moving a net: the arithmetic", () => {
  const oneToOne = { otherValue: (x: bigint) => x, assetInOther: (x: bigint) => x };

  it("splits all-asset balances to the range's ratio", () => {
    // The range wants equal value on both sides.
    const split = splitForRange({ looseAsset: 1_000n, looseOther: 0n, unitAsset: 50n, unitOther: 50n, ...oneToOne });
    assert.deepEqual(split, { assetToOther: true, amount: 500n });
  });

  it("swaps the excess back when the other side is overweight", () => {
    const split = splitForRange({ looseAsset: 100n, looseOther: 900n, unitAsset: 50n, unitOther: 50n, ...oneToOne });
    assert.deepEqual(split, { assetToOther: false, amount: 400n });
  });

  it("leaves dust alone — a swap that small costs more than it fixes", () => {
    assert.isNull(splitForRange({ looseAsset: 500n, looseOther: 500n, unitAsset: 50n, unitOther: 50n, ...oneToOne }));
    assert.isNull(splitForRange({ looseAsset: 0n, looseOther: 0n, unitAsset: 50n, unitOther: 50n, ...oneToOne }));
  });

  it("a range the price is below wants only the asset side it holds there", () => {
    const split = splitForRange({ looseAsset: 300n, looseOther: 700n, unitAsset: 100n, unitOther: 0n, ...oneToOne });
    assert.deepEqual(split, { assetToOther: false, amount: 700n });
  });

  it("takes out the shortfall's share of the position, with a margin, and never more than there is", () => {
    const base = { looseValue: 100n, positionValue: 10_000n, positionLiquidity: 1_000_000n };
    assert.equal(liquidityToReturn({ owed: 50n, ...base }), 0n, "loose balances already cover it");
    assert.equal(liquidityToReturn({ owed: 1_100n, ...base }), 103_000n);
    assert.equal(liquidityToReturn({ owed: 50_000n, ...base }), 1_000_000n);
  });
});
