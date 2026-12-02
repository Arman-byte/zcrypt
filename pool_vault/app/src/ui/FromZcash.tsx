// Into the shielded pool straight from Zcash — the private way in.

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import type { FederationStatus, MarketSnapshot } from "../api/relayer";
import { MINTS } from "../api/chain";
import type { PlaygroundApi } from "../playground";
import { unitsFrom } from "../pool/asset_deposit";
import { COMMON_SIZES, commonSizeUnits } from "@repo/scripts/common_sizes";
import { amountBeforeFee } from "@repo/scripts/pool_fees";
import { noteAfterEntryFee } from "@repo/federation/fees";
import { paymentRequestUri } from "../pool/zip321";
import { Icon, Spinner } from "./components";
import { Copy } from "./Copy";

/// Zcash's block spacing before NU7, for a federation that doesn't publish its own.
const BLOCK_SECONDS = 75;

export function FromZcash({
  memo,
  federation,
  playground,
  balance,
  onRescan,
  token,
}: {
  memo: string | null;
  federation: FederationStatus | null;
  playground: PlaygroundApi | null;
  /// The pool the note is in.
  token?: { label: string; decimals: number; mint: string };
  /// This wallet's shielded balance, to notice the note arriving.
  balance: bigint;
  onRescan: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /// Set once a send went out: the balance it has to rise above.
  const [waiting, setWaiting] = useState<{ from: bigint; amount: bigint } | null>(null);

  let amount: bigint | null = null;
  try {
    amount = typed.trim() === "" ? null : unitsFrom(typed, 8);
  } catch {
    amount = null;
  }
  const feeBps = federation?.entry.feeBps ?? null;
  const arrives = amount !== null && feeBps !== null ? noteAfterEntryFee(amount, feeBps) : null;
  const converted = token && token.label !== "ZEC";
  const zecSizes = COMMON_SIZES.ZEC.map((size, i) => ({ size, zat: commonSizeUnits("ZEC", 8)[i] }));
  const sendFor = (noteZat: bigint) =>
    feeBps === null ? null : (Number(amountBeforeFee(noteZat, feeBps)) / 1e8).toFixed(8).replace(/\.?0+$/, "");
  const commonNote = arrives !== null && zecSizes.some(({ zat }) => zat === arrives);
  const perZec = converted ? tokensPerZec(federation?.markets ?? [], token.mint) : null;
  const uri =
    federation && memo && amount !== null && amount > 0n
      ? paymentRequestUri({ address: federation.zcashDepositAddress, amountZat: amount, memoText: memo })
      : null;
  const minutes = federation ? Math.ceil((federation.minConfirmations * (federation.blockSeconds ?? BLOCK_SECONDS)) / 60) : null;
  /// The same request as a QR code.
  const [qr, setQr] = useState<string | null>(null);

  useEffect(() => {
    if (!uri) {
      setQr(null);
      return;
    }
    let current = true;
    // Black on white whatever the theme: some scanners can't read it inverted.
    QRCode.toDataURL(uri, { errorCorrectionLevel: "M", margin: 2, width: 438, color: { dark: "#000000", light: "#ffffff" } })
      .then((url) => current && setQr(url))
      .catch(() => current && setQr(null));
    return () => {
      current = false;
    };
  }, [uri]);

  // While a deposit is on its way, look for the note every 15 seconds.
  useEffect(() => {
    if (!waiting) return;
    if (balance > waiting.from) {
      setWaiting(null);
      return;
    }
    const timer = setInterval(() => void onRescan(), 15_000);
    return () => clearInterval(timer);
  }, [waiting, balance, onRescan]);

  async function sendFromPlayground() {
    if (!playground || !federation || !memo || amount === null) return;
    setError(null);
    setBusy("Sending from the playground's Zcash wallet…");
    try {
      await playground.sendDeposit({
        toAddress: federation.zcashDepositAddress,
        amountZat: amount.toString(),
        memoHex: Buffer.from(memo, "utf8").toString("hex"),
      });
      setWaiting({ from: balance, amount });
      setBusy(`Mining ${federation.minConfirmations + 1} blocks so the federation sees it confirmed…`);
      // Zallet needs a moment to broadcast before the blocks that confirm it.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await playground.mine(federation.minConfirmations + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="card">
      <h3>From Zcash</h3>
      <p className="small">
        <strong>The private way in.</strong> Your Zcash wallet sends shielded ZEC; the federation creates your note
        on Solana from its own funds. Nothing on Solana names you — no wallet of yours signs, pays or receives
        anything there.
      </p>

      <div className="field-row">
        <input
          className="input"
          inputMode="decimal"
          placeholder="0.0 ZEC to send from Zcash"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          disabled={busy !== null}
          aria-label="ZEC to send from Zcash"
        />
      </div>
      {!converted && feeBps !== null && (
        <div className="earn-quick">
          {zecSizes.map(({ size, zat }) => (
            <button
              key={size}
              className={arrives === zat ? "earn-share-option selected" : "earn-share-option"}
              disabled={busy !== null}
              onClick={() => setTyped(sendFor(zat) ?? "")}
            >
              {size} ZEC note
            </button>
          ))}
        </div>
      )}
      {arrives !== null && arrives > 0n && feeBps !== null && (
        <p className="muted small">
          {converted ? (
            <>
              Your note: {perZec !== null ? <>about {((Number(arrives) / 1e8) * perZec).toFixed(Math.min(token!.decimals, 6))} </> : "the value of "}
              {perZec !== null ? token!.label : `${(Number(arrives) / 1e8).toFixed(8)} ZEC in ${token!.label}`}, after the{" "}
              {(feeBps / 100).toFixed(2)}% entry fee. The exact amount is fixed at the oracle price when your deposit
              confirms, and the federation buys it for you.
            </>
          ) : (
            <>
              Your note: {(Number(arrives) / 1e8).toFixed(8)} ZEC, after the {(feeBps / 100).toFixed(2)}% entry fee
              {commonNote
                ? " — a common size, so its entry into the pool looks like everyone else's."
                : ". Not a common size: its entry into the pool is public and easy to pick out. Pick a note size above instead."}
            </>
          )}{" "}
          It appears after {federation!.minConfirmations} confirmations (about {minutes} minutes) and a short random delay,
          so its timing doesn't point back to your send.
        </p>
      )}

      {federation && memo ? (
        <>
          <div className="field-label small">Send to</div>
          <div className="mono small break">
            {federation.zcashDepositAddress} <Copy text={federation.zcashDepositAddress} />
          </div>
          <div className="field-label small">With this memo, exactly</div>
          <pre className="memo">{memo}</pre>
          <Copy text={memo} label="Copy memo" />
          <p className="hint small">
            Send from your own Zcash wallet, with this exact memo — not from an exchange, which usually can't add one. A
            payment without it, or with a changed one, can't be credited or returned, and may be lost. You are
            responsible for sending it correctly.
          </p>
          {uri && (
            <div className="actions">
              {playground && (
                <button className="btn" disabled={busy !== null} onClick={() => void sendFromPlayground()}>
                  {busy ? <Spinner /> : null}
                  {busy ?? "Send it from the playground's Zcash wallet"}
                </button>
              )}
              <a className="btn secondary" href={uri}>
                Open in wallet
                <Icon name="external" />
              </a>
            </div>
          )}
          {qr && (
            <figure className="qr">
              <img src={qr} alt="QR code of this payment: the address, amount and memo" />
              <figcaption className="small muted">
                Scan with your phone's Zcash wallet. It fills in the address, the amount and the memo; you check them and
                send.
              </figcaption>
            </figure>
          )}
        </>
      ) : (
        <p className="muted small">
          <Spinner /> {memo ? "reading the federation's deposit address…" : "reading your note address…"}
        </p>
      )}

      {waiting && (
        <p className="small">
          <Spinner /> On its way: the federation creates your note after its confirmations and a random delay. This
          page checks every 15 seconds.
        </p>
      )}
      {error && <div className="hint bad-text">{error}</div>}
    </div>
  );
}

function tokensPerZec(markets: MarketSnapshot[], mint: string): number | null {
  const zec = MINTS.zec.toBase58();
  for (const market of markets) {
    const price = Number(market.price);
    if (!(price > 0)) continue;
    if (market.base.mint === zec && market.quote.mint === mint) return price;
    if (market.base.mint === mint && market.quote.mint === zec) return 1 / price;
  }
  return null;
}

