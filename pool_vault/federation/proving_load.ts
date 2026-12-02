import { readFileSync } from "fs";
import * as path from "path";

/// One stream of windows the relayer fills with decoys.
export interface ProvingLane {
  kind: "asset" | "vault";
  id: number;
  /// Decoys a quiet window needs: k.
  proofsPerWindow: number;
  windowMs: number;
}

/// Above this share of the machine, the warning says so.
export const PROVING_SHARE_WARN = 0.7;
export const PROVING_SHARE_SKIPS = 0.9;

export function provingLanes(args: {
  /// Asset windows that have a cover budget — the others carry users only and prove nothing.
  coveredAssets: number[];
  /// Vault windows.
  vaults: number[];
  opsPerWindow: number;
  windowMs: number;
}): ProvingLane[] {
  const lane = (kind: ProvingLane["kind"]) => (id: number): ProvingLane => ({
    kind,
    id,
    proofsPerWindow: args.opsPerWindow,
    windowMs: args.windowMs,
  });
  return [...args.coveredAssets.map(lane("asset")), ...args.vaults.map(lane("vault"))];
}

export interface ProvingLoad {
  /// Fraction of the machine's time spent proving, 0 = idle, 1 = flat out.
  share: number;
  /// Proofs a minute.
  perMinute: number;
  /// Vaults that could be added (at the same k and window) before `share` passes `target`.
  vaultHeadroom: number;
}

/// `proofMs`: what one typed proof takes on this machine.
export function provingLoad(lanes: ProvingLane[], proofMs: number, target = PROVING_SHARE_WARN): ProvingLoad {
  let perMinute = 0;
  let share = 0;
  for (const lane of lanes) {
    perMinute += (lane.proofsPerWindow * 60_000) / lane.windowMs;
    share += (lane.proofsPerWindow * proofMs) / lane.windowMs;
  }
  const like = lanes.find((l) => l.kind === "vault") ?? lanes[0];
  const perVault = like ? (like.proofsPerWindow * proofMs) / like.windowMs : 0;
  const vaultHeadroom = perVault > 0 ? Math.max(0, Math.floor((target - share) / perVault + 1e-9)) : 0;
  return { share, perMinute, vaultHeadroom };
}

/// What the load means, for the start-up log.
export function describeProvingLoad(lanes: ProvingLane[], proofMs: number): { line: string; level: "ok" | "warn" | "skips" } {
  const load = provingLoad(lanes, proofMs);
  const count = (kind: ProvingLane["kind"]) => lanes.filter((l) => l.kind === kind).length;
  const pct = Math.round(load.share * 100);
  const base =
    `decoy proving: ${count("asset")} covered asset and ${count("vault")} vault window(s) need ` +
    `${Math.round(load.perMinute)} proof(s) a minute (measured ${Math.round(proofMs)} ms each) — about ${pct}% of this machine`;
  if (load.share >= PROVING_SHARE_SKIPS) {
    return {
      level: "skips",
      line:
        `WARNING: ${base}. Windows will be skipped, and skipped windows publish when people act. ` +
        "Raise RELAYER_WINDOW_MS, lower RELAYER_OPS_PER_WINDOW, move vaults to another relayer, or use a bigger machine",
    };
  }
  if (load.share > PROVING_SHARE_WARN) {
    return {
      level: "warn",
      line: `WARNING: ${base}, over the ${PROVING_SHARE_WARN * 100}% that leaves a window slack — a busy moment can skip one`,
    };
  }
  return { level: "ok", line: `${base}; room for about ${load.vaultHeadroom} more vault(s) at this rate` };
}

/// Whether this machine can prove every window's decoys in time, said before the first window runs.
export async function reportProvingLoad(args: { lanes: ProvingLane[]; log: (message: string) => void }): Promise<void> {
  if (args.lanes.length === 0) return;
  const proofMs = await measureProofMs().catch((err) => {
    args.log(`could not time a decoy proof, so the proving load is unknown: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (proofMs !== null) args.log(describeProvingLoad(args.lanes, proofMs).line);
}

const CIRCUITS_DIR = path.join(__dirname, "..", "circuits");
const FIXTURE = {
  input: path.join(CIRCUITS_DIR, "input_joinsplit_typed.json"),
  wasm: path.join(CIRCUITS_DIR, "joinsplit_typed_js", "joinsplit_typed.wasm"),
  zkey: path.join(CIRCUITS_DIR, "joinsplit_typed_final.zkey"),
};

/// Times real typed join-split proofs, the way the decoys make them (snarkjs, from the artifact files).
export async function measureProofMs(runs = 2): Promise<number> {
  const loaded: any = await import("snarkjs");
  const groth16 = loaded.groth16 ?? loaded.default?.groth16;
  const input = JSON.parse(readFileSync(FIXTURE.input, "utf8"));
  await groth16.fullProve(input, FIXTURE.wasm, FIXTURE.zkey);
  let total = 0;
  for (let i = 0; i < runs; i++) {
    const started = Date.now();
    await groth16.fullProve(input, FIXTURE.wasm, FIXTURE.zkey);
    total += Date.now() - started;
  }
  return total / runs;
}
