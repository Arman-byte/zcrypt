// Moving cover value back to the relayer (asset_decoys.ts).

import type { FederationState } from "./state";

export interface CoverReturnPolicy {
  /// The relayer's wallet.
  relayer: string;
  /// Asset id → the fixed amount one return sends, in the asset's base units.
  units: Map<number, bigint>;
  slotSeconds: number;
}

export const DEFAULT_COVER_RETURN_SLOT_SECONDS = 3_600;

export function coverOwed(state: FederationState, assetId: number): bigint {
  let owed = 0n;
  for (const settlement of state.settlements()) {
    if (settlement.status === "done" && settlement.coverValue !== undefined && settlement.assetId === assetId) {
      owed += BigInt(settlement.coverValue);
    }
  }
  for (const record of state.coverReturns()) {
    if (record.assetId === assetId) owed -= BigInt(record.amount);
  }
  return owed;
}

export function nextCoverReturnSlot(fromMs: number, slotSeconds: number, randomInt: (maxExclusive: number) => number): number {
  const slotMs = slotSeconds * 1000;
  return fromMs + slotMs + randomInt(slotMs);
}

export type CoverReturnStep = { action: "wait" } | { action: "skip" } | { action: "return"; amount: bigint };

export function coverReturnStep(args: { nowMs: number; slotMs: number; owed: bigint; unit: bigint }): CoverReturnStep {
  if (args.nowMs < args.slotMs) return { action: "wait" };
  if (args.owed < args.unit) return { action: "skip" };
  return { action: "return", amount: args.unit };
}

/// `{"41":"5000000000"}` → asset id 41 returns 5 SOL at a time.
export function parseCoverReturnUnits(name: string, raw: string | undefined): Map<number, bigint> {
  const units = new Map<number, bigint>();
  if (raw === undefined || raw.trim() === "") return units;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be JSON like {"41":"5000000000"}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${name} must be a JSON object`);
  for (const [assetId, unit] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\d+$/.test(assetId)) throw new Error(`${name}: "${assetId}" is not an asset id`);
    if (typeof unit !== "string" || !/^[1-9]\d*$/.test(unit)) throw new Error(`${name}: asset ${assetId} needs a positive whole number as a string`);
    units.set(Number(assetId), BigInt(unit));
  }
  return units;
}
