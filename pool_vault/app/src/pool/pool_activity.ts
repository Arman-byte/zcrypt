import { useSyncExternalStore } from "react";
import type { Returning } from "./vault_ops";

export type PoolActivityKind = "deposit" | "withdraw" | "move-in";

export interface PoolActivity {
  vaultId: number;
  /// The pair, for pages that show it away from the pool.
  pair: string;
  kind: PoolActivityKind;
  startedAt: number;
  /// What it's doing now; null once finished.
  status: string | null;
  /// Set when it finishes.
  outcome: { done: string; signatures?: string[] } | { error: string } | null;
  returning?: Returning | null;
}

let current: PoolActivity | null = null;
const listeners = new Set<() => void>();

function set(next: PoolActivity | null) {
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePoolActivity(): PoolActivity | null {
  return useSyncExternalStore(subscribe, () => current);
}

export const poolActivityRunning = (activity: PoolActivity | null) => activity !== null && activity.outcome === null;

function warnOnUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

export async function runPoolActivity(
  meta: { vaultId: number; pair: string; kind: PoolActivityKind },
  work: (
    onStatus: (status: string) => void,
    onReturning: (rest: Returning | null) => void
  ) => Promise<{ done: string; signatures?: string[] }>
): Promise<void> {
  if (poolActivityRunning(current)) throw new Error("another pool operation is still running");
  set({ ...meta, startedAt: Date.now(), status: "starting", outcome: null });
  window.addEventListener("beforeunload", warnOnUnload);
  try {
    const outcome = await work(
      (status) => current && set({ ...current, status }),
      (returning) => current && set({ ...current, returning })
    );
    set({ ...current!, status: null, outcome, returning: null });
  } catch (err) {
    set({ ...current!, status: null, outcome: { error: err instanceof Error ? err.message : String(err) }, returning: null });
  } finally {
    window.removeEventListener("beforeunload", warnOnUnload);
  }
}

/// Clears a finished operation's message.
export function dismissPoolActivity() {
  if (current && current.outcome !== null) set(null);
}
