// The connect dialog.

import { useEffect, useState } from "react";
import { demoMode, demoWalletOnly, playgroundMode, walletBroadcasts } from "../config";
import { Session } from "../pool/session";
import { DetectedWallet, WalletSigner, connectWallet, detectWallets } from "../pool/wallet";
import { Icon, Spinner, TokenMark } from "./components";

/// Solana wallets this app knows how to talk to, whether or not they are here.
const SOLANA_WALLETS = [
  { name: "Phantom", site: "https://phantom.com" },
  { name: "Solflare", site: "https://solflare.com" },
];

/// Zcash wallets that can send a shielded payment carrying a memo, which is all a deposit needs.
const ZCASH_WALLETS = ["Zashi", "Zodl", "Zingo", "Zkool"];

function friendly(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/reject|denied|declin|cancel/i.test(text)) return "You declined the signature. Nothing was shared.";
  return text;
}

export function WalletPicker({ open, onClose, onSession }: { open: boolean; onClose: () => void; onSession: (session: Session) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [detected, setDetected] = useState<DetectedWallet[]>([]);

  useEffect(() => {
    if (!open) return;
    setDetected(detectWallets());
    const timer = setTimeout(() => setDetected(detectWallets()), 400);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  async function connect(name: string, signer: () => Promise<WalletSigner>) {
    setBusy(name);
    setError(null);
    try {
      onSession(await Session.open(await signer()));
      onClose();
    } catch (err) {
      setError(friendly(err));
    } finally {
      setBusy(null);
    }
  }

  const found = (name: string) => detected.find((wallet) => wallet.name === name);
  // A wallet that injected itself but isn't one of the two named above.
  const others = detected.filter((wallet) => !SOLANA_WALLETS.some((known) => known.name === wallet.name));

  return (
    <div className="modal-backdrop" onClick={onClose} role="presentation">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wallet-picker-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <h2 id="wallet-picker-title">Connect Wallet</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="wallet-group">
          <div className="wallet-group-head">
            <TokenMark symbol="SOL" />
            <div>
              <div className="wallet-group-name">Solana</div>
              <div className="small muted">Sign once to open your shielded balance. No transaction, no SOL needed.</div>
            </div>
          </div>

          {demoMode && (
            <button
              className="wallet-option"
              disabled={busy !== null}
              onClick={() => void connect("demo", async () => (await import("../demo_wallet")).loadDemoWallet().signer)}
            >
              <span>
                <span className="wallet-option-name">Demo wallet</span>
                <span className="small muted"> — test only, kept in this browser. Nothing to install.</span>
              </span>
              {busy === "demo" ? (
                <span className="small muted">
                  <Spinner /> signing…
                </span>
              ) : (
                <span className="wallet-chip local">Testnet</span>
              )}
            </button>
          )}

          {!demoWalletOnly && SOLANA_WALLETS.map((wallet) => {
            const here = found(wallet.name);
            return here ? (
              <button
                key={wallet.name}
                className="wallet-option"
                disabled={busy !== null}
                onClick={() => void connect(wallet.name, () => connectWallet(here, { broadcasts: walletBroadcasts }))}
              >
                <span className="wallet-option-name">{wallet.name}</span>
                {busy === wallet.name ? (
                  <span className="small muted">
                    <Spinner /> waiting…
                  </span>
                ) : (
                  <span className="wallet-chip">Detected</span>
                )}
              </button>
            ) : (
              <a
                key={wallet.name}
                className="wallet-option absent"
                href={wallet.site}
                target="_blank"
                rel="noreferrer noopener"
              >
                <span className="wallet-option-name">{wallet.name}</span>
                <span className="small muted">
                  Install <Icon name="external" size={12} />
                </span>
              </a>
            );
          })}

          {!demoWalletOnly && others.map((wallet) => (
            <button
              key={wallet.name}
              className="wallet-option"
              disabled={busy !== null}
              onClick={() => void connect(wallet.name, () => connectWallet(wallet, { broadcasts: walletBroadcasts }))}
            >
              <span className="wallet-option-name">{wallet.name}</span>
              {busy === wallet.name ? (
                <span className="small muted">
                  <Spinner /> waiting…
                </span>
              ) : (
                <span className="wallet-chip">Detected</span>
              )}
            </button>
          ))}

          {playgroundMode && !demoWalletOnly && (
            <button
              className="wallet-option"
              disabled={busy !== null}
              onClick={() => void connect("playground", async () => (await import("../playground")).loadPlaygroundWallet())}
            >
              <span className="wallet-option-name">Playground wallet</span>
              {busy === "playground" ? (
                <span className="small muted">
                  <Spinner /> signing…
                </span>
              ) : (
                <span className="wallet-chip local">Local stack</span>
              )}
            </button>
          )}
        </div>

        <div className="wallet-group">
          <div className="wallet-group-head">
            <TokenMark symbol="ZEC" />
            <div>
              <div className="wallet-group-name">
                Zcash <span className="wallet-chip quiet">You pay from it</span>
              </div>
              <div className="small muted">Pay from any Zcash wallet that sends a memo.</div>
            </div>
          </div>
          <div className="wallet-names">
            {ZCASH_WALLETS.map((name) => (
              <span className="wallet-name-chip" key={name}>
                {name}
              </span>
            ))}
          </div>
        </div>

        {error && <p className="small bad-text">{error}</p>}
      </div>
    </div>
  );
}
