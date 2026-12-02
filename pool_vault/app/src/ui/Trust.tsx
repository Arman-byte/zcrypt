import { FederationConfig } from "../api/chain";
import { RelayerInfo, zcashBridgeOff } from "../api/relayer";
import { Icon, Notice, PageHeader, useNow } from "./components";
import { Copy } from "./Copy";
import { ago, percent, zec, zecShort } from "./format";

export interface NetworkPath {
  service: string;
  oblivious: boolean;
  detail: string;
}

export function Trust({
  info,
  config,
  network,
}: {
  info: RelayerInfo | null;
  config: FederationConfig | null;
  network: NetworkPath[];
}) {
  const now = useNow(5000);
  const federation = info?.federation ?? null;
  const bridgeOff = zcashBridgeOff(federation);
  const near = info?.near ?? null;
  const direct = network.filter((path) => !path.oblivious).map((path) => path.service);

  return (
    <>
      <PageHeader title="Trust" subtitle="What you are relying on, in the operator's own numbers." />

      <div className="grid-2">
        <section className="card">
          <div className="card-title">
            <Icon name="eye" size={15} className="bad-text" />
            What the operator can see
          </div>
          <ul className="bullets">
            {bridgeOff ? (
              <>
                <li>
                  the Zcash addresses in your 1Click quotes — your refund address coming in, your payout address going
                  out — since its relayer asks 1Click for them; NEAR records both publicly anyway
                </li>
                <li>the amount of each deposit and exit it pays the Solana fee for — public on chain too</li>
              </>
            ) : (
              <>
                <li>the amount and memo of every deposit it receives</li>
                <li>which addresses exits are paid to, once it decrypts them</li>
              </>
            )}
            <li>every deposit into and spend from the pool, as anyone can — they are on a public chain</li>
            <li>
              {direct.length === 0
                ? "the address this page connects from — for its own servers, only through the relay in between"
                : `the address this page connects from, wherever this page asks directly (${direct.join(", ")})`}
            </li>
          </ul>
        </section>
        <section className="card">
          <div className="card-title">
            <Icon name="lock" size={15} className="good-text" />
            What it cannot
          </div>
          <ul className="bullets">
            <li>which deposit a spend came from</li>
            <li>which stealth wallet is yours</li>
            <li>your note secrets — they never leave this page</li>
            <li>spend your notes — the pool releases a note only to a proof made from your signature</li>
            {bridgeOff && near && (
              <li>
                redirect a deposit or an exit — this page checks 1Click's own signature on every quote, and that it pays
                the address you gave
              </li>
            )}
          </ul>
        </section>
      </div>

      {bridgeOff ? (
        <Notice tone="bad" title="The pool program holds the tokens that back your notes">
          No federation holds your ZEC: it moves between Zcash and Solana through NEAR Intents, and the ZEC on Solana is
          NEAR's bridged token — worth a ZEC only while NEAR's bridge holds the ZEC behind it. In the pool, whoever holds
          the pool program's upgrade key could replace the program itself, and one key holds it today, not a multisig. An
          operator who lost that key, or misused it, could take the funds. These are the largest things you are trusting,
          and neither is a cryptographic guarantee.
        </Notice>
      ) : (
        <Notice tone="bad" title="The federation holds the ZEC that backs your notes">
          Your deposit funds its stock, and your note is a claim on it. One key controls that stock today — no multisig, no
          threshold signing, no published proof of reserves — and whoever holds the pool program's upgrade key could replace
          the program itself. An operator who lost those keys, or misused them, could take the funds. This is the largest
          thing you are trusting, and it is not a cryptographic guarantee.
        </Notice>
      )}

      {config?.paused && (
        <Notice tone="bad" title="The pool is paused">
          The federation authority has paused the pool program. Deposits and spends are refused until it is unpaused.
        </Notice>
      )}

      <section className="card">
        <h2>What it publishes</h2>
        {federation && bridgeOff ? (
          <div className="kv">
            {near ? (
              <>
                <KV label="shield fee (NEAR deposits)" value={`${zec(near.shieldFeeZat)} ZEC`} />
                {near.exits && <KV label="exits (NEAR)" value="no relayer fee — the stealth wallet pays its own transaction" />}
              </>
            ) : (
              <KV label="Zcash" value="no way in or out from here" />
            )}
            <KV label="pool status" value={config ? (config.paused ? "paused" : "running") : "reading…"} />
            <KV label="last published" value={ago(now / 1000 - federation.updatedAt)} />
            <KV label="request proof of work" value={info?.pow && info.pow.difficultyBits > 0 ? `${info.pow.difficultyBits} bits` : "off"} />
          </div>
        ) : federation ? (
          <>
            <div className="kv">
              <KV label="entry fee" value={percent(federation.entry.feeBps)} />
              <KV
                label="exit fee"
                value={federation.exit.feeBps < 0 ? `${percent(federation.exit.feeBps)} — a rebate` : percent(federation.exit.feeBps)}
                good={federation.exit.feeBps < 0}
              />
              {federation.stock?.solanaZat !== undefined && <KV label="stock on Solana" value={`${zec(federation.stock.solanaZat)} ZEC`} />}
              {federation.stock?.zcashAtLeastZat !== undefined && (
                <KV label="stock on Zcash" value={`at least ${zecShort(federation.stock.zcashAtLeastZat)} ZEC`} />
              )}
              <KV label="deposits funded at" value={`${federation.minConfirmations} confirmations`} />
              <KV label="pool status" value={config ? (config.paused ? "paused" : "running") : "reading…"} />
              <KV label="last published" value={ago(now / 1000 - federation.updatedAt)} />
              <KV label="request proof of work" value={info?.pow && info.pow.difficultyBits > 0 ? `${info.pow.difficultyBits} bits` : "off"} />
            </div>
            <p className="small muted fine">
              The Zcash stock is rounded down to whole steps on purpose: an exact balance would let anyone watch a payout
              leave it.
            </p>
          </>
        ) : (
          <p className="small muted">No fresh numbers from the federation right now.</p>
        )}
      </section>

      <section className="card">
        <h2>How this page reaches the network</h2>
        <div className="kv">
          {network.map((path) => (
            <div className="kv-row" key={path.service}>
              <span>{path.service}</span>
              <span className={path.oblivious ? "good-text" : "bad-text"}>
                {path.oblivious ? "through a privacy relay" : "direct"} — {path.detail}
              </span>
            </div>
          ))}
        </div>
        <p className="small muted fine">
          {network.some((path) => path.oblivious)
            ? "A relayed request is encrypted to the operator's gateway before it leaves this page: the relay sees where it " +
              "came from but not what is in it, and the operator sees what is in it but not where it came from. That holds " +
              "only while the relay is run by someone other than the operator — if one party runs both, it buys nothing."
            : "Nothing stands between this page and the operator's servers, so they see the address you connect from next to " +
              "every asset you sync and every operation you send. Reaching them over Tor or through a relay is what hides it."}
        </p>
      </section>

      <section className="card">
        <h2>Addresses you can check yourself</h2>
        <div className="addresses">
          {info && <Address label="pool program" value={info.programId} />}
          {config && <Address label="federation authority" value={config.authority.toBase58()} />}
          {config && <Address label="federation operator" value={config.operator.toBase58()} />}
          {info && <Address label="relayer" value={info.relayer} />}
          {federation && !bridgeOff && <Address label="Zcash deposit address" value={federation.zcashDepositAddress} />}
          {bridgeOff && near && <Address label="relayer's shield-fee account" value={near.feeAccount} />}
        </div>
        <p className="small muted fine">
          {bridgeOff
            ? "1Click's quotes are checked against the key its own SDK pins, built into this page — not one its server hands over."
            : "The key an exit's address is encrypted to is read from the pool program itself, not from this page's server — so nobody in between can swap in a key of their own."}
        </p>
      </section>
    </>
  );
}

function KV({ label, value, good }: { label: string; value: string; good?: boolean }) {
  return (
    <div className="kv-row">
      <span>{label}</span>
      <span className={good ? "mono good-text" : "mono"}>{value}</span>
    </div>
  );
}

function Address({ label, value }: { label: string; value: string }) {
  return (
    <div className="address-row">
      <span className="address-label">
        {label}
        <Copy text={value} />
      </span>
      <span className="mono wrap">{value}</span>
    </div>
  );
}
