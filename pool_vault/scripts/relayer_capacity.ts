import { PROVING_SHARE_WARN, describeProvingLoad, measureProofMs, provingLanes, provingLoad } from "../federation/proving_load";

function flag(name: string, fallback: number): number {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  const value = Number(process.argv[at + 1]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} needs a number`);
  return value;
}

const ids = (n: number, from: number) => Array.from({ length: n }, (_, i) => from + i);

async function main(): Promise<void> {
  const assets = flag("assets", 3);
  const vaults = flag("vaults", 4);
  const k = flag("k", 2);
  const windowMs = flag("window", 60_000);

  console.log("timing proofs on this machine…");
  const proofMs = await measureProofMs(3);
  const lanes = (opsPerWindow: number, ms: number, v = vaults) =>
    provingLanes({ coveredAssets: ids(assets, 40), vaults: ids(v, 1), opsPerWindow, windowMs: ms });

  console.log(describeProvingLoad(lanes(k, windowMs), proofMs).line);
  console.log(`\nmost vaults under ${PROVING_SHARE_WARN * 100}% of this machine (with ${assets} covered asset windows):`);
  console.log("  window    k=2   k=3   k=4");
  for (const ms of [30_000, 60_000, 120_000]) {
    const row = [2, 3, 4].map((kk) => {
      const load = provingLoad(lanes(kk, ms, 0), proofMs);
      return String(load.share > PROVING_SHARE_WARN ? 0 : load.vaultHeadroom).padStart(5);
    });
    console.log(`  ${String(ms / 1000).padStart(4)} s  ${row.join(" ")}`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
