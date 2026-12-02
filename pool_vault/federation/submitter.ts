// Constant-rate submission.

import { randomInt } from "crypto";
import { POOL_ROOT_HISTORY_SIZE } from "../scripts/sol_pool";

/// Sends one prepared operation and resolves with its signature.
export type SendOp = () => Promise<string>;

/// An operation this relayer won't take, with the HTTP status the caller should see.
export class SubmissionRefused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export interface ConstantRateOptions {
  /// The lanes this relayer runs a window for.
  lanes: number[];
  /// `k`: operations sent per window, per lane.
  opsPerWindow: number;
  windowMs: number;
  decoy: (laneId: number) => Promise<SendOp | null>;
  /// Whether a lane has cover at all.
  hasCover?: (laneId: number) => boolean;
  /// How many operations may wait on one lane before the relayer starts refusing.
  maxQueued?: number;
  /// Deterministic ordering in tests.
  shuffle?: <T>(items: T[]) => T[];
  log?: (message: string) => void;
  windowMsFor?: (laneId: number) => number;
  stagger?: { first: number; total: number };
  /// What a lane is called in the log and in refusals: "asset" (the default) or "vault".
  label?: string;
  windowOf?: (laneId: number) => Promise<LaneWindow | null>;
  /// How often a lane on `windowOf` reads its window. Default 1 s.
  pollMs?: number;
  now?: () => number;
}

/// One lane's window as the chain has it.
export interface LaneWindow {
  /// Changes every time a window opens.
  window: number;
  /// When the open window opened (a vault's last mark).
  openedAtMs: number;
  /// Between windows: no operation of this lane can land.
  sealed: boolean;
}

interface Waiting {
  send: SendOp;
  resolve: (signature: string) => void;
  reject: (err: unknown) => void;
}

/// One slot in a window. `waiting` is the client to answer, absent for a decoy.
interface Slot {
  send: SendOp;
  waiting?: Waiting;
}

function defaultShuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export class ConstantRateSubmitter {
  private readonly queues = new Map<number, Waiting[]>();
  private readonly reserved = new Map<number, Waiting[]>();
  private readonly held = new Set<number>();
  private readonly idleWaiters = new Map<number, (() => void)[]>();
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<number>();
  /// Lanes on `windowOf`: the last slot each one fired, and whether a read of its window is still out.
  private readonly fired = new Map<number, { window: number; slot: number; at: number }>();
  private readonly reading = new Set<number>();

  constructor(private readonly options: ConstantRateOptions) {
    if (options.opsPerWindow < 1) throw new Error("a window with no operations in it sends nothing, ever");
    if (options.windowMs < 1) throw new Error("windowMs must be positive");
  }

  private get maxQueued(): number {
    return this.options.maxQueued ?? Math.max(this.options.opsPerWindow, POOL_ROOT_HISTORY_SIZE - this.options.opsPerWindow);
  }

  covers(laneId: number): boolean {
    return this.options.lanes.includes(laneId);
  }

  /// Takes an operation and resolves when the window that carries it has sent it.
  submit(laneId: number, send: SendOp): Promise<string> {
    if (!this.covers(laneId)) {
      throw new SubmissionRefused(503, `${this.options.label ?? "asset"} ${laneId} has no submission window on this relayer`);
    }
    const queue = this.queues.get(laneId) ?? [];
    if (queue.length >= this.maxQueued) {
      throw new SubmissionRefused(503, "too many operations are waiting; try again shortly");
    }
    return new Promise<string>((resolve, reject) => {
      queue.push({ send, resolve, reject });
      this.queues.set(laneId, queue);
    });
  }

  reserve(laneId: number, send: SendOp): Promise<string> {
    if (!this.covers(laneId)) throw new SubmissionRefused(503, `${this.options.label ?? "asset"} ${laneId} has no submission window on this relayer`);
    return new Promise<string>((resolve, reject) => {
      const queue = this.reserved.get(laneId) ?? [];
      queue.push({ send, resolve, reject });
      this.reserved.set(laneId, queue);
    });
  }

  /// Holds users' operations on a lane out of its windows, or lets them back.
  hold(laneId: number, held: boolean): void {
    if (held) this.held.add(laneId);
    else this.held.delete(laneId);
  }

  idle(laneId: number): Promise<void> {
    if (!this.running.has(laneId)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = this.idleWaiters.get(laneId) ?? [];
      waiters.push(resolve);
      this.idleWaiters.set(laneId, waiters);
    });
  }

  queued(laneId: number): number {
    return this.queues.get(laneId)?.length ?? 0;
  }

  private windowMsFor(laneId: number): number {
    return this.options.windowMsFor?.(laneId) ?? this.options.windowMs;
  }

  phaseOffsetMs(laneId: number): number {
    const index = this.options.lanes.indexOf(laneId);
    const { first, total } = this.options.stagger ?? { first: 0, total: this.options.lanes.length };
    return Math.floor(((first + index) * this.windowMsFor(laneId)) / Math.max(total, 1));
  }

  windowOffsetMs(laneId: number): number {
    const windowMs = this.windowMsFor(laneId);
    return Math.floor(windowMs / 4 + this.phaseOffsetMs(laneId) / 2);
  }

  /// One look at a lane's window, firing it if a slot is due.
  async clockTick(laneId: number): Promise<boolean> {
    const windowOf = this.options.windowOf;
    if (!windowOf || this.reading.has(laneId)) return false;
    this.reading.add(laneId);
    try {
      const view = await windowOf(laneId);
      if (!view || view.sealed) return false;
      const windowMs = this.windowMsFor(laneId);
      const offset = this.windowOffsetMs(laneId);
      const now = (this.options.now ?? Date.now)();
      const slot = Math.floor((now - view.openedAtMs - offset) / windowMs);
      if (slot < 0) return false;
      const last = this.fired.get(laneId);
      if (last && last.window === view.window && slot <= last.slot) return false;
      // Never sooner than the offset after the last one.
      if (last && now - last.at < offset) return false;
      this.fired.set(laneId, { window: view.window, slot, at: now });
      void this.runOneLane(laneId);
      return true;
    } catch (err) {
      this.options.log?.(`${this.options.label ?? "asset"} ${laneId}: couldn't read its window: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      this.reading.delete(laneId);
    }
  }

  start(): void {
    if (this.timers.length > 0) return;
    if (this.options.windowOf) {
      for (const laneId of this.options.lanes) {
        const timer = setInterval(() => void this.clockTick(laneId), this.options.pollMs ?? 1_000);
        timer.unref?.();
        this.timers.push(timer);
      }
      return;
    }
    for (const laneId of this.options.lanes) {
      const windowMs = this.windowMsFor(laneId);
      const begin = setTimeout(() => {
        const timer = setInterval(() => void this.runOneLane(laneId), windowMs);
        timer.unref?.();
        this.timers.push(timer);
        void this.runOneLane(laneId);
      }, windowMs + this.phaseOffsetMs(laneId));
      // Don't hold the process open on the windows alone.
      begin.unref?.();
      this.timers.push(begin);
    }
  }

  stop(): void {
    // clearInterval clears a timeout too: Node shares one timer type.
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  /// Runs one window for every covered lane.
  async runWindow(): Promise<void> {
    await Promise.all(this.options.lanes.map((laneId) => this.runOneLane(laneId)));
  }

  private async runOneLane(laneId: number): Promise<void> {
    if (this.running.has(laneId)) {
      this.options.log?.(`${this.options.label ?? "asset"} ${laneId}: window skipped, the previous one is still running — the rate is slipping, so raise windowMs or lower opsPerWindow`);
      return;
    }
    this.running.add(laneId);
    try {
      await this.runLaneWindow(laneId);
    } finally {
      this.running.delete(laneId);
      for (const resolve of this.idleWaiters.get(laneId) ?? []) resolve();
      this.idleWaiters.delete(laneId);
    }
  }

  private async runLaneWindow(laneId: number): Promise<void> {
    const startedAt = Date.now();
    const reserved = this.reserved.get(laneId) ?? [];
    const slots: Slot[] = reserved.splice(0, this.options.opsPerWindow).map((waiting) => ({ send: waiting.send, waiting }));
    const own = slots.length;
    if (!this.held.has(laneId)) {
      const queue = this.queues.get(laneId) ?? [];
      slots.push(...queue.splice(0, this.options.opsPerWindow - slots.length).map((waiting) => ({ send: waiting.send, waiting })));
    }
    const users = slots.length - own;

    const decoysAt = Date.now();
    const covered = this.options.hasCover?.(laneId) ?? true;
    while (covered && slots.length < this.options.opsPerWindow) {
      const decoy = await this.options.decoy(laneId).catch((err) => {
        this.options.log?.(`${this.options.label ?? "asset"} ${laneId}: building a decoy failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      if (!decoy) {
        this.options.log?.(
          `${this.options.label ?? "asset"} ${laneId}: no decoy available — this window sends ${slots.length} of ${this.options.opsPerWindow}, ` +
            "so the count on chain moves with real traffic"
        );
        break;
      }
      slots.push({ send: decoy });
    }

    const sendsAt = Date.now();
    const shuffle = this.options.shuffle ?? defaultShuffle;
    let sent = 0;
    for (const slot of shuffle(slots)) {
      try {
        const signature = await slot.send();
        sent++;
        slot.waiting?.resolve(signature);
      } catch (err) {
        if (slot.waiting) slot.waiting.reject(err);
        else this.options.log?.(`${this.options.label ?? "asset"} ${laneId}: a decoy failed to send: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (sent > 0) {
      const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
      const done = Date.now();
      this.options.log?.(
        `${this.options.label ?? "asset"} ${laneId}: window sent ${sent} operation(s), ${users} of them users' — ` +
          `${seconds(done - startedAt)} (decoys ${seconds(sendsAt - decoysAt)}, sends ${seconds(done - sendsAt)})`
      );
    }
  }
}
