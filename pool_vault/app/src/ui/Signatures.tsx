import { playgroundMode } from "../config";
import { Copy } from "./Copy";

/// Where Solana Explorer reaches the playground's validator from this browser.
const PLAYGROUND_VALIDATOR = import.meta.env.VITE_PLAYGROUND_VALIDATOR_URL ?? "http://127.0.0.1:8899";

const explorerUrl = (signature: string) =>
  `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(PLAYGROUND_VALIDATOR)}`;

export function TxSignatures({ signatures }: { signatures: readonly string[] }) {
  if (signatures.length === 0) return null;
  return (
    <div className="tx-signatures small">
      {signatures.map((signature, i) => (
        <div key={signature} className="tx-signature">
          <span className="muted">{signatures.length > 1 ? `Transaction ${i + 1}` : "Transaction"}</span>{" "}
          <span className="mono wrap">{signature}</span> <Copy text={signature} />
          {playgroundMode && (
            <>
              {" · "}
              <a href={explorerUrl(signature)} target="_blank" rel="noreferrer noopener">
                View in Solana Explorer
              </a>
            </>
          )}
        </div>
      ))}
      {playgroundMode && (
        <div className="muted">
          See what the public sees: <span className="mono">./scripts/playground.sh observe &lt;signature&gt;</span>
        </div>
      )}
    </div>
  );
}
