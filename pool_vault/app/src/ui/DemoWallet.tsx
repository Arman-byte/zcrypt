import { useEffect, useState } from "react";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { MINTS } from "../api/chain";
import { demoMode } from "../config";
import { DemoApi } from "../demo";
import { Notice, Spinner } from "./components";
import { amountOf } from "./format";

export function DemoWalletNotice({ demo, connection, publicKey, onForget }: { demo: DemoApi; connection: Connection; publicKey: PublicKey; onForget: () => void }) {
  const [lamports, setLamports] = useState<number | null>(null);
  const [usdcHeld, setUsdcHeld] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<"sol" | "usdc" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState<{ sol: number; each: number; usdc: number; usdcEach: bigint | null } | null>(null);

  const refresh = async () => {
    setLamports(await connection.getBalance(publicKey, "confirmed").catch(() => null));
    // No token account yet is none held, not an error.
    const account = getAssociatedTokenAddressSync(MINTS.usdc, publicKey, true);
    setUsdcHeld(await connection.getTokenAccountBalance(account, "confirmed").then((balance) => BigInt(balance.value.amount), () => 0n));
    const info = await demo.info().catch(() => null);
    if (info) setLeft({ sol: info.solRequestsLeft, each: info.solPerRequest, usdc: info.usdcRequestsLeft, usdcEach: info.usdcPerRequest });
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publicKey.toBase58()]);

  async function get(token: "sol" | "usdc") {
    setBusy(token);
    setError(null);
    try {
      await (token === "sol" ? demo.sol(publicKey.toBase58()) : demo.usdc(publicKey.toBase58()));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function forget() {
    if (!window.confirm("Throw this demo wallet away? Its notes go with it — on testnet, so nothing of value.")) return;
    // Behind the build flag, so a mainnet bundle has no demo wallet module.
    if (demoMode) void import("../demo_wallet").then(({ forgetDemoWallet }) => {
      forgetDemoWallet();
      onForget();
    });
  }

  const sol = lamports === null ? "…" : (lamports / LAMPORTS_PER_SOL).toLocaleString(undefined, { maximumFractionDigits: 4 });
  return (
    <Notice
      tone="neutral"
      title="You're using the demo wallet"
      action={
        <>
          <button className="btn small" disabled={busy !== null || left?.sol === 0} onClick={() => void get("sol")}>
            {busy === "sol" ? <Spinner /> : null}
            {left ? `Get ${left.each} test SOL` : "Get test SOL"}
          </button>{" "}
          {left?.usdcEach != null && (
            <>
              <button className="btn small" disabled={busy !== null || left.usdc === 0} onClick={() => void get("usdc")}>
                {busy === "usdc" ? <Spinner /> : null}
                Get {(Number(left.usdcEach) / 1e6).toLocaleString()} test USDC
              </button>{" "}
            </>
          )}
          <button className="btn secondary small" disabled={busy !== null} onClick={forget}>
            Forget it
          </button>
        </>
      }
    >
      A test-only wallet this page made for you and keeps in this browser, on the demo's own Solana chain: {sol} SOL
      {usdcHeld !== null && usdcHeld > 0n && `, ${amountOf(MINTS.usdc, usdcHeld)}`}. You only need SOL to deposit from
      this wallet — coming from Zcash, the relayer pays. USDC is for shielding into the USDC pool.
      {left?.sol === 0 && " You've had today's test SOL."}
      {left?.usdc === 0 && left.usdcEach !== null && " You've had today's test USDC."}
      {error && <span className="bad-text"> {error}</span>}
    </Notice>
  );
}

/// On every page of a demo build: what's real here and what isn't, before a tester does anything.
export function DemoBanner({ zcash = "testnet" }: { zcash?: "regtest" | "testnet" | "off" }) {
  const chains = {
    testnet: "Zcash testnet, and a Solana chain run just for this demo.",
    regtest: "A local Zcash regtest chain, and a Solana chain run just for this demo.",
    off: "A Solana chain run just for this demo; the Zcash side is simulated, so no real testnet ZEC moves.",
  }[zcash];
  return (
    <Notice tone="warn" title="A test demo — nothing here is worth anything">
      {chains} The code is unaudited. NEAR Intents has no testnet, so a
      stand-in we run plays its 1Click service and pays in test ZEC from a float we fund: a step marked{" "}
      <StandInChip /> is ours, not NEAR's. No wallets needed — make a demo wallet, and the demo sends the test ZEC for
      your deposit.
    </Notice>
  );
}

/// Marks a step the testnet stand-in for NEAR Intents plays.
export function StandInChip() {
  if (!demoMode) return null;
  return (
    <span className="wallet-chip quiet" title="NEAR Intents has no testnet: a stand-in run by this demo plays 1Click">
      stand-in
    </span>
  );
}
