// The local-stack page: mine blocks, watch what the federation does.

import { useCallback, useEffect, useState } from "react";
import { PlaygroundApi } from "../playground";
import { Notice, PageHeader, Spinner } from "./components";

export function Playground({ playground, onMined }: { playground: PlaygroundApi; onMined: () => void }) {
  const [height, setHeight] = useState<number | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshLog = useCallback(async () => {
    try {
      setLines(await playground.log());
    } catch {
      // The log is a convenience; its absence isn't worth an error.
    }
  }, [playground]);

  useEffect(() => {
    void refreshLog();
    const timer = setInterval(() => void refreshLog(), 3000);
    return () => clearInterval(timer);
  }, [refreshLog]);

  async function mine(blocks: number) {
    setBusy(blocks);
    setError(null);
    try {
      setHeight(await playground.mine(blocks));
      await refreshLog();
      onMined();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        title="Local stack"
        subtitle={
          playground.drivesZcash
            ? "Your own regtest chain and Solana validator. None of this exists in a real build."
            : playground.zcashNetwork === "off"
              ? "Your own Solana validator, no Zcash: NEAR Intents is played by a local fake 1Click. None of this exists in a real build."
              : playground.standIn
                ? "Zcash testnet with your own Solana validator. NEAR Intents has no testnet, so a stand-in plays it with real testnet ZEC."
              : "Zcash testnet with your own Solana validator. None of this exists in a real build."
        }
      />

      {playground.drivesZcash ? (
        <section className="card">
          <h2>Mine Zcash blocks</h2>
          <p className="card-sub">Mining is something only this local chain allows. A deposit is funded once it has enough confirmations.</p>
          <div className="actions">
            <button className="btn secondary" disabled={busy !== null} onClick={() => void mine(1)}>
              {busy === 1 ? <Spinner /> : null}
              Mine 1 block
            </button>
            <button className="btn" disabled={busy !== null} onClick={() => void mine(10)}>
              {busy === 10 ? <Spinner /> : null}
              Mine 10 blocks
            </button>
            {height !== null && <span className="small muted">height {height}</span>}
          </div>
          {error && <div className="hint bad-text">{error}</div>}
        </section>
      ) : playground.zcashNetwork === "off" ? (
        <Notice tone="neutral" title="No Zcash here">
          Deposits come in through the fake 1Click: Shielded balance → ZEC → "From Zcash, through NEAR Intents" → "Send it
          (playground)". Exits go to it the same way, and it marks them paid without a Zcash chain behind it.
        </Notice>
      ) : playground.standIn ? (
        <Notice tone="neutral" title="NEAR Intents, played by a stand-in">
          Deposits: Shielded balance → ZEC → "From Zcash, through NEAR Intents", then pay the address it shows from a testnet
          wallet, or "Send it (playground)" to pay from the playground's user Zallet. Exits are paid in testnet ZEC from the
          stand-in's own float. The federation's bridge is off.
        </Notice>
      ) : (
        <Notice tone="neutral" title="Blocks come from the network">
          About one every 75 seconds. Pay deposits from your own Zcash wallet app — nothing here mines or sends.
        </Notice>
      )}

      <section className="card">
        <h2>What the federation is doing</h2>
        <pre className="log">{lines.length ? lines.join("\n") : "…"}</pre>
      </section>
    </>
  );
}
