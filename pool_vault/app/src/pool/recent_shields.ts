// This wallet's recent shields from a Solana wallet, kept so a send can warn before it undoes them.

const RECENT_SHIELDS_KEY = "zcrypt.recent-shields.v1";
/// How long a shield counts as recent.
export const RECENT_SHIELD_MS = 24 * 3_600_000;
/// How close a send has to be to a shield to pair with it.
const MATCH_BPS = 500n;

export interface RecentShield {
  owner: string;
  assetId: number;
  amount: bigint;
  at: number;
}

type StoredShield = Omit<RecentShield, "amount"> & { amount: string };

function readShields(storage: Pick<Storage, "getItem">): StoredShield[] {
  const raw = storage.getItem(RECENT_SHIELDS_KEY);
  return raw ? (JSON.parse(raw) as StoredShield[]) : [];
}

function defaultStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function rememberShield(shield: RecentShield, storage: Pick<Storage, "getItem" | "setItem"> | null = defaultStorage()): void {
  if (!storage) return;
  try {
    // Expired ones go, whoever's they are: they protect nothing any more.
    const kept = readShields(storage).filter((entry) => shield.at - entry.at < RECENT_SHIELD_MS);
    storage.setItem(RECENT_SHIELDS_KEY, JSON.stringify([...kept, { ...shield, amount: shield.amount.toString() }]));
  } catch {
    // Without storage there's no warning after a reload; the send still works.
  }
}

export function pairingShield(
  owner: string,
  assetId: number,
  payout: bigint,
  now = Date.now(),
  storage: Pick<Storage, "getItem"> | null = defaultStorage()
): RecentShield | null {
  if (!storage || payout <= 0n) return null;
  try {
    const matches = readShields(storage)
      .map((entry) => ({ ...entry, amount: BigInt(entry.amount) }))
      .filter(
        (entry) =>
          entry.owner === owner &&
          entry.assetId === assetId &&
          now - entry.at < RECENT_SHIELD_MS &&
          close(entry.amount, payout)
      );
    return matches.sort((a, b) => b.at - a.at)[0] ?? null;
  } catch {
    return null;
  }
}

function close(shielded: bigint, payout: bigint): boolean {
  const gap = shielded > payout ? shielded - payout : payout - shielded;
  return gap * 10_000n <= shielded * MATCH_BPS;
}
