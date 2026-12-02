import { assert } from "chai";
import { BoundaryChain, BoundaryCover, BoundaryRelayer, closeDueWindows, closingState } from "../federation/vault_boundary";
import type { WindowCover } from "../federation/vault_cover";
import type { OpenVaultOp, VaultView } from "../federation/vault_windows";
import { poseidonN } from "../scripts/join_split";

const NOW = 1_800_000_000_000;
const WINDOW_MS = 60_000;
const SCALE = 1_000_000_000_000n;
const totals = { totalShares: 1_000_000n, deployed: 1_000_000n, withdrawFeeBps: 0n };

const view = (vaultId: number, overrides: Partial<VaultView> = {}): VaultView => ({
  vaultId,
  assetId: 40,
  totalShares: totals.totalShares,
  deployed: totals.deployed,
  pendingOps: 0,
  sealed: false,
  netted: false,
  window: 7,
  hasPosition: false,
  undeployed: 0n,
  owedToPool: 0n,
  valuedAtMs: NOW - WINDOW_MS,
  ...overrides,
});

/// A user's allocation of `value`, opened exactly as the chain records it.
async function allocation(vaultId: number, value: bigint): Promise<OpenVaultOp> {
  const salt = 12345n;
  const intent = { sumIn: value, sumOut: value, salt };
  return {
    id: `op-${value}`,
    payer: "relayer",
    op: { inType: 0, outType: vaultId, rate: SCALE, amountDigest: await poseidonN(value, value, salt), intent },
  };
}

function fakes(
  options: {
    ops?: OpenVaultOp[];
    plan?: WindowCover["plan"];
    cover?: bigint;
    failSecond?: boolean;
    vaults?: VaultView[];
    refuse?: number;
    refusal?: string;
  } = {}
) {
  const events: string[] = [];
  let refusals = options.refuse ?? 0;
  const settled: { relayerNet: bigint; bootstrap: bigint }[] = [];
  let usersNetSeen: bigint | null = null;
  const relayer: BoundaryRelayer = {
    holdVault: (id, held) => void events.push(`${held ? "hold" : "release"} ${id}`),
    vaultWindowIdle: async (id) => void events.push(`idle ${id}`),
    reservedVaultOp: async (body: any) => {
      if (refusals > 0) {
        refusals--;
        events.push(`refused ${body.step}`);
        throw new Error(options.refusal ?? "transaction rejected: UnknownMerkleRoot (if you just synced, retry in a few seconds)");
      }
      events.push(`send ${body.step}`);
      return "signature";
    },
  };
  const chain: BoundaryChain = {
    liquidityVaults: async () => options.vaults ?? [view(1)],
    openVaultOps: async (id) => {
      events.push(`open ${id}`);
      return options.ops ?? [];
    },
    sealVaultWindow: async (id) => {
      events.push(`seal ${id}`);
      return "sealed";
    },
    vaultTotals: async () => totals,
  };
  const plan = options.plan === undefined ? { first: { direction: "allocate" as const, spend: [3], split: 1n }, second: { direction: "redeem" as const, amount: 5n }, net: 50n } : options.plan;
  const cover: BoundaryCover = {
    handles: (id) => id === 1,
    planWindow: async (_id, usersNet) => {
      usersNetSeen = usersNet;
      return { target: 100n, cover: options.cover ?? 50n, bootstrap: 0n, plan, totals };
    },
    buildFirst: async () => {
      events.push("build first");
      return { body: { step: "first" }, effect: 60n, spent: [3] };
    },
    buildSecond: async (_id, _planned, retryOf) => {
      if (options.failSecond) throw new Error("the rest never showed up");
      events.push(retryOf ? `rebuild second from ${retryOf.spent}` : "build second");
      return { body: { step: "second" }, effect: -10n, spent: [7] };
    },
    settle: (_id, relayerNet, bootstrap) => void settled.push({ relayerNet, bootstrap }),
  };
  const logs: string[] = [];
  const deps = { relayer, chain, cover, windowMs: WINDOW_MS, now: () => NOW, log: (m: string) => logs.push(m) };
  return { deps, events, settled, logs, usersNet: () => usersNetSeen };
}

describe("vault boundary: the relayer closes the window", () => {
  it("★ holds users, reads the window, sends its rounding last, then seals and lets users back", async () => {
    const { deps, events, settled, usersNet } = fakes({ ops: [await allocation(1, 50n)] });
    await closeDueWindows(deps);
    assert.deepEqual(events, ["release 1", "hold 1", "idle 1", "open 1", "build first", "send first", "build second", "send second", "idle 1", "seal 1", "release 1"]);
    assert.equal(usersNet(), 50n, "the users' net, opened from the window's own records");
    assert.deepEqual(settled, [{ relayerNet: 50n, bootstrap: 0n }], "the carry moves by what actually landed");
  });

  it("leaves a vault alone until its window is due, and one it doesn't round", async () => {
    const { deps, events } = fakes({ vaults: [view(1, { valuedAtMs: NOW - 1_000 }), view(2), view(1, { sealed: true })] });
    await closeDueWindows(deps);
    assert.deepEqual(events, ["release 1", "release 1"], "nothing closed: only its users let through, as every boundary pass does");
  });

  it("★ seals only once the slot that carried the rounding has finished sending", async () => {
    // The relayer's conversion resolves mid-slot; the slot's decoys are still going out.
    const { deps, events } = fakes({ ops: [await allocation(1, 50n)] });
    let slotDone!: () => void;
    let idleCalls = 0;
    deps.relayer.vaultWindowIdle = async (id) => {
      events.push(`idle ${id}`);
      if (++idleCalls === 2) await new Promise<void>((resolve) => (slotDone = resolve));
    };
    const pass = closeDueWindows(deps);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.include(events, "send second");
    assert.notInclude(events, "seal 1", "not while the slot's decoys are still sending");
    slotDone();
    await pass;
    assert.deepEqual(events.slice(-3), ["idle 1", "seal 1", "release 1"]);
  });

  it("still seals on time when rounding fails part-way, and records only what landed", async () => {
    const { deps, events, settled, logs } = fakes({ failSecond: true });
    await closeDueWindows(deps);
    assert.includeMembers(events, ["send first", "seal 1", "release 1"]);
    assert.notInclude(events, "send second");
    assert.deepEqual(settled, [{ relayerNet: 60n, bootstrap: 0n }]);
    assert.isTrue(logs.some((m) => m.includes("off the grid")));
  });

  it("★ proves a conversion again when the tree moved on under it, and lands the window on the grid", async () => {
    const { deps, events, settled, logs } = fakes({ refuse: 2 });
    await closeDueWindows(deps);
    assert.deepEqual(events.slice(4, 10), ["build first", "refused first", "build first", "refused first", "build first", "send first"]);
    assert.includeMembers(events, ["send second", "seal 1"]);
    assert.deepEqual(settled, [{ relayerNet: 50n, bootstrap: 0n }], "both landed: the full rounding");
    assert.isFalse(logs.some((m) => m.includes("off the grid")));
    assert.equal(logs.filter((m) => m.includes("proving it again")).length, 2);
  });

  it("proves the second again from the same note it picked", async () => {
    const { deps, events, settled } = fakes();
    deps.relayer.reservedVaultOp = (() => {
      let calls = 0;
      return async (body: any) => {
        calls++;
        if (calls === 2) throw new Error("the pool's tree moved on while this waited for its window");
        events.push(`send ${body.step}`);
        return "signature";
      };
    })();
    await closeDueWindows(deps);
    assert.include(events, "rebuild second from 7");
    assert.deepEqual(settled, [{ relayerNet: 50n, bootstrap: 0n }]);
  });

  it("gives up after three attempts, and seals with what landed", async () => {
    const { deps, events, settled, logs } = fakes({ refuse: 3 });
    await closeDueWindows(deps);
    assert.equal(events.filter((e) => e === "build first").length, 3);
    assert.notInclude(events, "send first");
    assert.include(events, "seal 1");
    assert.deepEqual(settled, [{ relayerNet: 0n, bootstrap: 0n }]);
    assert.isTrue(logs.some((m) => m.includes("off the grid")));
  });

  it("doesn't retry a refusal a fresh proof can't fix", async () => {
    const { deps, events, logs } = fakes({ refuse: 1, refusal: "transaction rejected: insufficient funds" });
    await closeDueWindows(deps);
    assert.equal(events.filter((e) => e === "build first").length, 1);
    assert.isTrue(logs.some((m) => m.includes("off the grid")));
  });

  it("seals with the net exact, and says so loudly, when the float can't round it", async () => {
    const { deps, events, logs } = fakes({ plan: null, cover: 30n });
    await closeDueWindows(deps);
    assert.deepEqual(events, ["release 1", "hold 1", "idle 1", "open 1", "idle 1", "seal 1", "release 1"]);
    assert.isTrue(logs.some((m) => m.startsWith("WARNING") && m.includes("published exact")));
  });

  it("★ keeps a vault with no shares yet closed to users through its first window, then lets them in", async () => {
    const fresh = fakes({ vaults: [view(1, { totalShares: 0n, deployed: 0n })] });
    await closeDueWindows(fresh.deps);
    assert.equal(fresh.events[0], "hold 1");
    assert.equal(fresh.events[fresh.events.length - 1], "hold 1", "still held after sealing: nothing can be redeemed to round a user's amount");
    assert.notInclude(fresh.events, "release 1");
    assert.isTrue(fresh.logs.some((m) => m.includes("has no shares yet")));

    const notYetDue = fakes({ vaults: [view(1, { totalShares: 0n, valuedAtMs: NOW - 1_000 })] });
    await closeDueWindows(notYetDue.deps);
    assert.deepEqual(notYetDue.events, ["hold 1"], "held between boundaries too");

    const opened = fakes({ vaults: [view(1, { valuedAtMs: NOW - 1_000 })] });
    await closeDueWindows(opened.deps);
    assert.deepEqual(opened.events, ["release 1"], "once its first window is netted it has shares, and users come in");
  });

  it("doesn't round a window holding an operation it can't open — the federation holds that one for review", async () => {
    const { deps, events } = fakes({ ops: [{ id: "bad", payer: "relayer", problem: "can't decrypt" }] });
    await closeDueWindows(deps);
    assert.deepEqual(events, ["release 1", "hold 1", "idle 1", "open 1", "idle 1", "seal 1", "release 1"]);
  });

  it("★ closes vaults on different assets side by side, and one asset's vaults one at a time", async () => {
    // Vaults 1 and 2 share asset 40's float, vault 3 is on asset 41.
    const events: string[] = [];
    const slots = new Map<number, () => void>();
    let vaults = [view(1), view(2), view(3, { assetId: 41 })];
    const relayer: BoundaryRelayer = {
      holdVault: (id, held) => void events.push(`${held ? "hold" : "release"} ${id}`),
      vaultWindowIdle: (id) => {
        events.push(`idle ${id}`);
        // The wait before sealing: the slot is already done.
        if (slots.has(id)) return Promise.resolve();
        return new Promise<void>((resolve) => slots.set(id, resolve));
      },
      reservedVaultOp: async () => "signature",
    };
    const chain: BoundaryChain = {
      liquidityVaults: async () => vaults,
      openVaultOps: async () => [],
      sealVaultWindow: async (id) => {
        events.push(`seal ${id}`);
        return "sealed";
      },
      vaultTotals: async () => totals,
    };
    const cover: BoundaryCover = {
      handles: () => true,
      planWindow: async () => ({ target: 0n, cover: 0n, bootstrap: 0n, plan: null, totals }),
      buildFirst: async () => ({ body: {}, effect: 0n }),
      buildSecond: async () => ({ body: {}, effect: 0n }),
      settle: () => undefined,
    };
    const state = closingState();
    const deps = { relayer, chain, cover, windowMs: WINDOW_MS, now: () => NOW, state };
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    const pass = closeDueWindows(deps);
    await settle();
    assert.include(events, "idle 1");
    assert.include(events, "idle 3", "vault 3 doesn't wait for vault 1's slot");
    assert.notInclude(events, "idle 2", "vault 2 spends the same float as vault 1, so it waits");

    // A later tick while all three are closing touches none of them: each close owns its vault's hold.
    events.length = 0;
    await closeDueWindows(deps);
    assert.deepEqual(events, []);

    slots.get(3)!();
    slots.get(1)!();
    await settle();
    assert.includeMembers(events, ["seal 3", "seal 1", "idle 2"]);

    events.length = 0;
    vaults = [view(1, { valuedAtMs: NOW }), view(2), view(3, { assetId: 41, valuedAtMs: NOW })];
    await closeDueWindows(deps);
    assert.deepEqual(events, ["release 1", "release 3"]);

    slots.get(2)!();
    await pass;
    assert.isEmpty([...state.closing]);
  });
});

