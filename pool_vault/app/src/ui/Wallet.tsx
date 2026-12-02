// Connecting the wallet whose signature the notes derive from.

import { useEffect, useRef, useState } from "react";
import { Session } from "../pool/session";
import { Icon } from "./components";
import { Copy } from "./Copy";
import { shortKey } from "./format";

/// The prompt on a page that needs a wallet.
export function ConnectCard({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="connect">
      <div className="connect-title">
        <Icon name="wallet" size={16} />
        Connect Wallet
      </div>
      <p className="small muted">
        You sign one message. It derives the keys that own your deposits — it approves no transaction and moves nothing.
        Signing again on any device brings the same notes back.
      </p>
      <button className="btn block" onClick={onConnect}>
        Connect Wallet
      </button>
      <p className="small muted fine">
        Coming from Zcash? You still connect a Solana wallet here, for this one signature. Your Zcash wallet is never
        connected: you pay deposits from it yourself.
      </p>
    </div>
  );
}

export function WalletBox({ session, onForget }: { session: Session | null; onForget: () => void }) {
  if (!session) return null;
  const key = session.signer.publicKey.toBase58();
  return (
    <div className="wallet-box">
      <span className="wallet-line">
        <span className="dot good" />
        {session.signer.label}
      </span>
      <span className="mono" title={key}>
        {shortKey(key)}
      </span>
      <button className="btn secondary small wallet-disconnect" onClick={onForget}>
        <Icon name="power" size={13} />
        Disconnect
      </button>
    </div>
  );
}

export function WalletMenu({ session, onDisconnect }: { session: Session; onDisconnect: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const key = session.signer.publicKey.toBase58();

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="wallet-menu" ref={box}>
      <button className="strip-wallet" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((now) => !now)} title={key}>
        <span className="dot good" />
        {shortKey(key)}
        <Icon name="chevron" size={12} className={open ? "flip" : undefined} />
      </button>
      {open && (
        <div className="wallet-menu-panel" role="menu">
          <div className="wallet-menu-head">
            <span className="wallet-line">
              <span className="dot good" />
              {session.signer.label}
            </span>
            <span className="mono small break">{key}</span>
            <Copy text={key} label="Copy address" />
          </div>
          <button
            className="wallet-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onDisconnect();
            }}
          >
            <Icon name="power" size={15} />
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
}
