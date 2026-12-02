//! Constant-rate submission.

import { assert } from "chai";
import { ConstantRateSubmitter, SendOp, SubmissionRefused } from "../federation/submitter";

const ASSET = 40;

/// Records every send, in order, and lets a test fail one of them.
function recorder(options: { failOn?: string } = {}) {
  const sent: string[] = [];
  const send = (label: string): SendOp => async () => {
    if (options.failOn === label) throw new Error(`${label} was rejected`);
    sent.push(label);
    return `signature-for-${label}`;
  };
  return { sent, send };
}

/// A decoy source that hands out labelled decoys, and can run dry.
function decoys(available = Infinity) {
  let made = 0;
  const calls = { built: 0 };
  return {
    calls,
    next: (recorded: string[]) => async (_laneId: number) => {
      calls.built++;
      if (made >= available) return null;
      const label = `decoy-${++made}`;
      return async () => {
        recorded.push(label);
        return `signature-for-${label}`;
      };
    },
  };
}

describe("constant-rate submission", () => {
  it("sends the same number of operations whether users are waiting or not", async () => {
    const { sent, send } = recorder();
    const source = decoys();
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 3,
      windowMs: 1_000,
      decoy: source.next(sent),
    });

    // A quiet window still puts three operations on chain.
    await submitter.runWindow();
    assert.lengthOf(sent, 3, "a window with no users in it is indistinguishable from a busy one");
    assert.sameMembers(sent, ["decoy-1", "decoy-2", "decoy-3"], "in whatever order the shuffle picked");

    // And a window with one user in it sends three as well.
    const users = submitter.submit(ASSET, send("user-a"));
    await submitter.runWindow();
    assert.equal(await users, "signature-for-user-a");
    assert.lengthOf(sent, 6, "still three");
    assert.include(sent.slice(3), "user-a");
    assert.lengthOf(
      sent.slice(3).filter((label) => label.startsWith("decoy")),
      2,
      "the user's operation displaced exactly one decoy"
    );
  });

  it("★ sends the operator's own operation in a decoy's slot, and holds users without moving the count", async () => {
    const { sent, send } = recorder();
    const source = decoys();
    const submitter = new ConstantRateSubmitter({ lanes: [ASSET], opsPerWindow: 3, windowMs: 1_000, decoy: source.next(sent) });

    submitter.hold(ASSET, true);
    const user = submitter.submit(ASSET, send("user-a"));
    const own = submitter.reserve(ASSET, send("rounding"));
    await submitter.runWindow();
    assert.equal(await own, "signature-for-rounding");
    assert.lengthOf(sent, 3, "still three a window");
    assert.notInclude(sent, "user-a", "a held user waits");
    assert.lengthOf(sent.filter((label) => label.startsWith("decoy")), 2, "the operator's operation took one decoy's slot");

    submitter.hold(ASSET, false);
    await submitter.runWindow();
    assert.equal(await user, "signature-for-user-a", "and goes out once released");
    assert.lengthOf(sent, 6);
  });

  it("says when nothing of a lane is mid-send", async () => {
    let release!: () => void;
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 1,
      windowMs: 1_000,
      decoy: async () => () => new Promise<string>((resolve) => (release = () => resolve("slow"))),
    });
    const window = submitter.runWindow();
    await new Promise((resolve) => setImmediate(resolve));
    let idle = false;
    const waiting = submitter.idle(ASSET).then(() => (idle = true));
    await new Promise((resolve) => setImmediate(resolve));
    assert.isFalse(idle, "a window is still sending");
    release();
    await window;
    await waiting;
    assert.isTrue(idle);
  });

  it("answers a client when its window sends it, not when it asked", async () => {
    const { send } = recorder();
    const submitter = new ConstantRateSubmitter({ lanes: [ASSET], opsPerWindow: 1, windowMs: 1_000, decoy: async () => null });

    let answered = false;
    const pending = submitter.submit(ASSET, send("user-a")).then((signature) => {
      answered = true;
      return signature;
    });
    // Give any accidental immediate send a chance to resolve.
    await new Promise((resolve) => setImmediate(resolve));
    assert.isFalse(answered, "an operation that answers immediately has already published its timing");
    assert.equal(submitter.queued(ASSET), 1);

    await submitter.runWindow();
    assert.equal(await pending, "signature-for-user-a");
    assert.equal(submitter.queued(ASSET), 0);
  });

  it("carries the overflow into later windows, oldest first", async () => {
    const { sent, send } = recorder();
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 1,
      windowMs: 1_000,
      decoy: async () => null,
    });

    const all = ["user-a", "user-b", "user-c"].map((label) => submitter.submit(ASSET, send(label)));
    for (let i = 0; i < 3; i++) await submitter.runWindow();

    assert.deepEqual(sent, ["user-a", "user-b", "user-c"], "nobody is passed over for arriving first");
    assert.deepEqual(await Promise.all(all), [
      "signature-for-user-a",
      "signature-for-user-b",
      "signature-for-user-c",
    ]);
  });

  it("mixes the users' operations in with the decoys instead of sending them first", async () => {
    const { sent, send } = recorder();
    const source = decoys();
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 3,
      windowMs: 1_000,
      decoy: source.next(sent),
      shuffle: (items) => [...items].reverse(),
    });

    void submitter.submit(ASSET, send("user-a"));
    await submitter.runWindow();

    assert.deepEqual(sent, ["decoy-2", "decoy-1", "user-a"], "the queued operation is not pinned to the front");
  });

  it("refuses a lane it runs no window for rather than sending it uncovered", async () => {
    const { send } = recorder();
    const submitter = new ConstantRateSubmitter({ lanes: [ASSET], opsPerWindow: 1, windowMs: 1_000, decoy: async () => null });

    assert.throws(() => submitter.submit(ASSET + 1, send("stranger")), SubmissionRefused);
  });

  it("refuses more than the queue holds", async () => {
    const { send } = recorder();
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 1,
      windowMs: 1_000,
      maxQueued: 2,
      decoy: async () => null,
    });

    void submitter.submit(ASSET, send("user-a"));
    void submitter.submit(ASSET, send("user-b"));
    assert.throws(() => submitter.submit(ASSET, send("user-c")), SubmissionRefused, /too many/);
  });

  it("says so when the float runs dry and the window goes out short", async () => {
    const { sent } = recorder();
    const source = decoys(1);
    const logs: string[] = [];
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 3,
      windowMs: 1_000,
      decoy: source.next(sent),
      log: (message) => logs.push(message),
    });

    await submitter.runWindow();

    assert.deepEqual(sent, ["decoy-1"], "it sends what it has");
    assert.isTrue(
      logs.some((message) => message.includes("no decoy available") && message.includes("1 of 3")),
      "a short window is a privacy failure and has to be visible"
    );
  });

  it("doesn't ask for cover on a lane that has none, nor warn about it every window", async () => {
    const { sent } = recorder();
    const logs: string[] = [];
    let asked = 0;
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 3,
      windowMs: 1_000,
      decoy: async () => (asked++, null),
      hasCover: () => false,
      log: (message) => logs.push(message),
    });

    await submitter.runWindow();

    assert.deepEqual(sent, []);
    assert.equal(asked, 0);
    assert.isFalse(logs.some((message) => message.includes("no decoy available")));
  });

  it("tells only the client whose operation failed, and still sends the rest of the window", async () => {
    const { sent, send } = recorder({ failOn: "user-a" });
    const source = decoys();
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 3,
      windowMs: 1_000,
      decoy: source.next(sent),
      shuffle: (items) => items,
    });

    const failing = submitter.submit(ASSET, send("user-a"));
    await submitter.runWindow();

    await failing.then(
      () => assert.fail("expected the client to hear about its own failure"),
      (err) => assert.match(String(err), /user-a was rejected/)
    );
    assert.deepEqual(sent, ["decoy-1", "decoy-2"], "one client's failure doesn't take the window with it");
  });

  it("keeps a decoy's failure to itself", async () => {
    const sent: string[] = [];
    const logs: string[] = [];
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 1,
      windowMs: 1_000,
      decoy: async () => async () => {
        throw new Error("blockhash not found");
      },
      log: (message) => logs.push(message),
    });

    await submitter.runWindow();

    assert.isEmpty(sent);
    assert.isTrue(logs.some((message) => message.includes("a decoy failed to send")));
  });

  it("never runs two windows at once, however slow a send is", async () => {
    const sent: string[] = [];
    let release: (() => void) | null = null;
    const submitter = new ConstantRateSubmitter({
      lanes: [ASSET],
      opsPerWindow: 1,
      windowMs: 1_000,
      decoy: async () => async () => {
        sent.push("decoy");
        await new Promise<void>((resolve) => (release = resolve));
        return "signature";
      },
      log: () => undefined,
    });

    const first = submitter.runWindow();
    await new Promise((resolve) => setImmediate(resolve));
    await submitter.runWindow(); // overlaps the first, which is still sending

    assert.lengthOf(sent, 1, "two windows at once would double the rate for that period");
    release!();
    await first;
  });

  it("runs a window for every lane it covers", async () => {
    const sent: string[] = [];
    const submitter = new ConstantRateSubmitter({
      lanes: [4, 9],
      opsPerWindow: 2,
      windowMs: 1_000,
      decoy: async (laneId) => async () => {
        sent.push(`lane-${laneId}`);
        return "signature";
      },
    });

    await submitter.runWindow();

    const perLane = sent.reduce<Record<string, number>>((count, lane) => ({ ...count, [lane]: (count[lane] ?? 0) + 1 }), {});
    assert.deepEqual(perLane, { "lane-4": 2, "lane-9": 2 }, "a lane's cover comes from its own lane");
  });

  it("a slow lane delays only itself", async () => {
    const sent: string[] = [];
    let releaseSlow: (() => void) | undefined;
    const submitter = new ConstantRateSubmitter({
      lanes: [4, 9],
      opsPerWindow: 1,
      windowMs: 1_000,
      decoy: async (laneId) => async () => {
        if (laneId === 4 && !releaseSlow) {
          await new Promise<void>((resolve) => (releaseSlow = resolve));
        }
        sent.push(`lane-${laneId}`);
        return "signature";
      },
      log: () => undefined,
    });

    const window = submitter.runWindow();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent, ["lane-9"], "the fast lane went out while the slow one was still proving");

    releaseSlow!();
    await window;
    assert.sameMembers(sent, ["lane-9", "lane-4"], "and the slow lane follows when it is ready");
  });

  it("spreads every lane's window evenly over the period, across both submitters", () => {
    const assets = new ConstantRateSubmitter({ lanes: [40, 41, 42], opsPerWindow: 2, windowMs: 60_000, decoy: async () => null, stagger: { first: 0, total: 5 } });
    const vaults = new ConstantRateSubmitter({ lanes: [1, 2], opsPerWindow: 2, windowMs: 60_000, decoy: async () => null, stagger: { first: 3, total: 5 } });
    assert.deepEqual([40, 41, 42].map((id) => assets.phaseOffsetMs(id)), [0, 12_000, 24_000]);
    assert.deepEqual([1, 2].map((id) => vaults.phaseOffsetMs(id)), [36_000, 48_000]);
  });

  it("a lane with its own window length is spread over that length", () => {
    const submitter = new ConstantRateSubmitter({
      lanes: [4, 40],
      opsPerWindow: 2,
      windowMs: 30_000,
      windowMsFor: (id) => (id === 4 ? 120_000 : 30_000),
      decoy: async () => null,
    });
    assert.equal(submitter.phaseOffsetMs(40), 15_000);
    assert.equal(submitter.phaseOffsetMs(4), 0);
  });

  it("on the clock, each lane's windows start on its own phase, one period apart", async () => {
    const started: [number, number][] = [];
    const t0 = Date.now();
    const submitter = new ConstantRateSubmitter({
      lanes: [1, 2, 3, 4],
      opsPerWindow: 1,
      windowMs: 200,
      decoy: async (id) => {
        started.push([id, Date.now() - t0]);
        return async () => `sig-${id}`;
      },
    });
    submitter.start();
    await new Promise((resolve) => setTimeout(resolve, 590));
    submitter.stop();
    const at = (id: number) => started.filter(([lane]) => lane === id).map(([, ms]) => ms);
    // First windows at 200, 250, 300, 350 ms; lane 1's second at 400 ms.
    assert.deepEqual(started.slice(0, 4).map(([id]) => id), [1, 2, 3, 4]);
    for (const [id, ms] of [[1, 200], [2, 250], [3, 300], [4, 350]]) assert.approximately(at(id)[0], ms, 40);
    assert.approximately(at(1)[1] - at(1)[0], 200, 40);
    const count = started.length;
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(started.length, count, "stop() ends every lane's windows");
  });

  describe("on the vault's own window", () => {
    const WINDOW = 60_000;
    function onWindow(view: { window: number; openedAtMs: number; sealed: boolean } | null, now: { ms: number }) {
      const fired: number[] = [];
      const submitter = new ConstantRateSubmitter({
        lanes: [1],
        opsPerWindow: 1,
        windowMs: WINDOW,
        label: "vault",
        decoy: async () => async () => {
          fired.push(now.ms);
          return "sig";
        },
        windowOf: async () => view,
        now: () => now.ms,
      });
      return { submitter, fired, set: (next: typeof view) => (view = next) };
    }
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it("folds a lane's phase into the middle half of its window", () => {
      const vaults = new ConstantRateSubmitter({ lanes: [1, 2], opsPerWindow: 2, windowMs: WINDOW, decoy: async () => null, stagger: { first: 3, total: 5 } });
      // Phases 36 s and 48 s → 15 s + half of each.
      assert.deepEqual([1, 2].map((id) => vaults.windowOffsetMs(id)), [33_000, 39_000]);
    });

    it("★ fires at its offset into the window, then once a period while the window stays open", async () => {
      const now = { ms: 1_000_000 };
      const { submitter, fired } = onWindow({ window: 7, openedAtMs: 1_000_000, sealed: false }, now);
      const offset = submitter.windowOffsetMs(1);
      assert.equal(offset, 15_000);
      for (const [at, expect] of [
        [0, false],
        [offset - 1, false],
        [offset, true],
        [offset + 1_000, false],
        [offset + WINDOW - 1, false],
        [offset + WINDOW, true],
        [offset + WINDOW + 500, false],
      ] as [number, boolean][]) {
        now.ms = 1_000_000 + at;
        assert.equal(await submitter.clockTick(1), expect, `at ${at} ms into the window`);
        await settle();
      }
      assert.lengthOf(fired, 2);
    });

    it("★ never fires while the window is sealed, and starts over from the next one's opening", async () => {
      const now = { ms: 1_000_000 };
      const lane = onWindow({ window: 7, openedAtMs: 1_000_000, sealed: false }, now);
      now.ms += 15_000;
      assert.isTrue(await lane.submitter.clockTick(1));
      await settle();

      // Sealed for netting across what would have been the next slot.
      lane.set({ window: 7, openedAtMs: 1_000_000, sealed: true });
      now.ms = 1_000_000 + 15_000 + WINDOW;
      assert.isFalse(await lane.submitter.clockTick(1), "a slot that lands in the seal is not sent");

      // Marked: window 8 opens 3 s later.
      const opened = now.ms + 3_000;
      lane.set({ window: 8, openedAtMs: opened, sealed: false });
      now.ms = opened + 14_999;
      assert.isFalse(await lane.submitter.clockTick(1));
      now.ms = opened + 15_000;
      assert.isTrue(await lane.submitter.clockTick(1));
      await settle();
      assert.lengthOf(lane.fired, 2);
    });

    it("a window open long before the relayer started fires once, not once per missed slot", async () => {
      const now = { ms: 10_000_000 };
      const { submitter, fired } = onWindow({ window: 3, openedAtMs: now.ms - 10 * WINDOW, sealed: false }, now);
      assert.isTrue(await submitter.clockTick(1));
      await settle();
      assert.isFalse(await submitter.clockTick(1));
      now.ms += 1_000;
      assert.isFalse(await submitter.clockTick(1));
      assert.lengthOf(fired, 1);
    });

    it("after a catch-up fire late in a slot, holds the next slot back an offset rather than skipping it", async () => {
      const now = { ms: 10_000_000 };
      // Open long enough that the relayer starts 2 s before a slot boundary.
      const { submitter, fired } = onWindow({ window: 3, openedAtMs: now.ms - 15_000 - 3 * WINDOW + 2_000 - WINDOW, sealed: false }, now);
      assert.isTrue(await submitter.clockTick(1), "the catch-up");
      await settle();
      now.ms += 2_000;
      assert.isFalse(await submitter.clockTick(1), "the next slot has begun, but the catch-up only just went");
      now.ms += 12_999;
      assert.isFalse(await submitter.clockTick(1));
      now.ms += 1;
      assert.isTrue(await submitter.clockTick(1), "an offset after the catch-up");
      await settle();
      assert.lengthOf(fired, 2);
    });

    it("doesn't fire a window it can't read, and says why", async () => {
      const logs: string[] = [];
      const submitter = new ConstantRateSubmitter({
        lanes: [1],
        opsPerWindow: 1,
        windowMs: WINDOW,
        label: "vault",
        decoy: async () => null,
        windowOf: async () => {
          throw new Error("rpc down");
        },
        log: (m) => logs.push(m),
      });
      assert.isFalse(await submitter.clockTick(1));
      assert.isTrue(logs.some((m) => m.includes("couldn't read its window") && m.includes("rpc down")));
      const gone = onWindow(null, { ms: 0 });
      assert.isFalse(await gone.submitter.clockTick(1));
    });
  });
});
