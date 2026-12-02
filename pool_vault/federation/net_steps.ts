import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";

import type { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { splPoolAssetPda } from "../scripts/join_split";
import { MINTS } from "../scripts/markets/addresses";

/// The steps used when VAULT_NET_STEP doesn't name an asset, by its mint.
export const DEFAULT_NET_STEPS: { mint: PublicKey; label: string; step: bigint }[] = [
  { mint: MINTS.zec, label: "ZEC", step: 100_000_000n },
  // Held as wrapped SOL, so the pool asset's mint is the native mint.
  { mint: MINTS.wsol, label: "SOL", step: 10_000_000_000n },
];

export function parseNetSteps(raw: string | undefined): Map<number, bigint> | null {
  if (raw !== undefined && raw.trim().toLowerCase() === "off") return null;
  const steps = new Map<number, bigint>();
  if (raw === undefined || raw.trim() === "") return steps;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`VAULT_NET_STEP must be "off" or JSON like {"40":"100000000"}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("VAULT_NET_STEP must be a JSON object");
  for (const [asset, step] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\d{1,3}$/.test(asset) || Number(asset) > 255) throw new Error(`VAULT_NET_STEP: "${asset}" is not an asset id`);
    if (typeof step !== "string" || !/^\d+$/.test(step)) throw new Error(`VAULT_NET_STEP: asset ${asset} needs a whole number as a string`);
    steps.set(Number(asset), BigInt(step));
  }
  return steps;
}

/// Each pool asset's rounding step, for the assets that have one.
export async function resolveNetSteps(
  program: anchor.Program<SolZcashBridge>,
  assetIds: number[],
  raw: string | undefined
): Promise<Map<number, bigint>> {
  const configured = parseNetSteps(raw);
  const steps = new Map<number, bigint>();
  if (configured === null) return steps;
  for (const assetId of assetIds) {
    let step = configured.get(assetId);
    if (step === undefined) {
      const account = await (program.account as any).splPoolAsset.fetch(splPoolAssetPda(program.programId, assetId));
      step = DEFAULT_NET_STEPS.find((d) => d.mint.equals(account.mint))?.step;
    }
    if (step !== undefined && step > 0n) steps.set(assetId, step);
  }
  return steps;
}

/// For logs: "asset 40 → 100000000".
export function describeNetSteps(steps: Map<number, bigint>): string {
  return steps.size === 0 ? "none" : [...steps].map(([asset, step]) => `asset ${asset} → ${step}`).join(", ");
}
