import { useSyncExternalStore } from "react";

/// The card an action started from, where its progress and result show.
export type AssetActionCard = "shield" | "send" | "stealth";

export interface AssetFinished {
  title: string;
  text: string;
  signature: string;
}

export interface AssetActivity {
  card: AssetActionCard;
  /// When it started; null for one refused before it started.
  startedAt: number | null;
  /// The stealth wallet it's working on, whose row shows the progress.
  walletIndex: number | null;
  /// What it's doing now; null once finished.
  status: string | null;
  outcome: { finished: AssetFinished } | { error: string } | null;
}

export const assetActivityKey = (owner: string, assetId: number) => `${owner}:${assetId}`;

const current = new Map<string, AssetActivity>();
const listeners = new Set<() => void>();

function set(key: string, next: AssetActivity | null) {
  if (next) current.set(key, next);
  else current.delete(key);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAssetActivity(key: string): AssetActivity | null {
  return useSyncExternalStore(subscribe, () => current.get(key) ?? null);
}

export const assetActivityRunning = (activity: AssetActivity | null | undefined) =>
  !!activity && activity.outcome === null;

let running = 0;

function warnOnUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

export async function runAssetActivity(
  key: string,
  meta: { card: AssetActionCard; walletIndex?: number | null },
  work: (report: {
    onStatus: (status: string | null) => void;
    onWallet: (index: number | null) => void;
  }) => Promise<AssetFinished>
): Promise<void> {
  if (assetActivityRunning(current.get(key))) throw new Error("another operation on this asset is still running");
  set(key, { card: meta.card, startedAt: Date.now(), walletIndex: meta.walletIndex ?? null, status: null, outcome: null });
  const update = (change: Partial<AssetActivity>) => {
    const now = current.get(key);
    if (now && now.outcome === null) set(key, { ...now, ...change });
  };
  if (running++ === 0) window.addEventListener("beforeunload", warnOnUnload);
  try {
    const finished = await work({
      onStatus: (status) => update({ status }),
      onWallet: (walletIndex) => update({ walletIndex }),
    });
    set(key, { ...current.get(key)!, status: null, walletIndex: null, outcome: { finished } });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    set(key, { ...current.get(key)!, status: null, walletIndex: null, outcome: { error } });
  } finally {
    if (--running === 0) window.removeEventListener("beforeunload", warnOnUnload);
  }
}

export function refuseAssetActivity(key: string, card: AssetActionCard, error: string) {
  if (assetActivityRunning(current.get(key))) return;
  set(key, { card, startedAt: null, walletIndex: null, status: null, outcome: { error } });
}
