// The landing page.

import { Link } from "react-router-dom";
import { PublicKey } from "@solana/web3.js";
import { MINTS } from "../api/chain";
import { FederationStatus, RelayerInfo, zcashBridgeOff } from "../api/relayer";
import { Session } from "../pool/session";
import { CrowdLine, Icon, PageHeader, Route, Stat, TokenMark } from "./components";
import { amountOf, groupDigits, percent, plural, tokenOf, zec } from "./format";
import { ConnectCard } from "./Wallet";

/// Zcash's target block spacing before NU7, for a federation that doesn't publish its own.
const BLOCK_SECONDS = 75;

export interface AssetHolding {
  assetId: number;
  mint: PublicKey;
  /// Every note in the asset's tree, decoys included: the crowd a note hides in.
  total: number;
  /// Null until this wallet's notes have been found.
  mine: { count: number; amount: bigint } | null;
}

function HeroCosts({ federation }: { federation: FederationStatus | null }) {
  // Without the Zcash bridge there are no entry or exit fees of its own to show.
  if (!federation || zcashBridgeOff(federation)) return null;
  const minutes = Math.ceil((federation.minConfirmations * (federation.blockSeconds ?? BLOCK_SECONDS)) / 60);
  const rebate = federation.exit.feeBps < 0;
  return (
    <dl className="hero-costs">
      <div>
        <dt>Entering</dt>
        <dd className="mono">{percent(federation.entry.feeBps)}</dd>
      </div>
      <div>
        <dt>Leaving</dt>
        <dd className={rebate ? "mono good-text" : "mono"}>
          {rebate ? `+${percent(-federation.exit.feeBps)}` : percent(federation.exit.feeBps)}
        </dd>
      </div>
      <div>
        <dt>Funded after</dt>
        <dd className="mono">~{minutes} min</dd>
      </div>
    </dl>
  );
}

/// What ZEC is worth, from the pool an exit would actually be filled on.
function HeroPrice({ federation }: { federation: FederationStatus | null }) {
  const market = federation?.markets?.find((candidate) => candidate.base.symbol === "ZEC" && candidate.quote.symbol === "USDC");
  if (!market) return null;
  const [whole, fraction = ""] = market.price.split(".");
  return (
    <Link to="/markets" className="hero-price">
      <span className="hero-price-mark">
        <TokenMark symbol="ZEC" large />
      </span>
      <span className="hero-price-body">
        <span className="hero-price-value mono">
          {groupDigits(whole)}
          <span className="muted">.{fraction.slice(0, 2) || "00"}</span> USDC
        </span>
        <span className="small muted">
          per ZEC on {market.venue} · {(market.feeBps / 100).toFixed(2)}% fee
        </span>
      </span>
      <Icon name="arrow" size={14} className="muted" />
    </Link>
  );
}

function PoolCrowds({ holdings }: { holdings: AssetHolding[] | null }) {
  if (holdings === null) return <p className="small muted">Reading the pool…</p>;
  if (holdings.length === 0) return <p className="small muted">This deployment has no pool assets yet.</p>;
  return (
    <>
      {holdings.map((holding) => (
        <CrowdLine
          key={holding.assetId}
          label={`the ${tokenOf(holding.mint).label} pool`}
          total={holding.total}
          mine={holding.mine?.count ?? 0}
        />
      ))}
    </>
  );
}

export function Overview({
  info,
  session,
  holdings,
  onConnect,
}: {
  info: RelayerInfo | null;
  session: Session | null;
  holdings: AssetHolding[] | null;
  onConnect: () => void;
}) {
  const federation = info?.federation ?? null;
  const bridgeOff = zcashBridgeOff(federation);
  const viaNear = bridgeOff && Boolean(info?.near);

  if (!session) {
    return (
      <>
        <section className="card hero">
          <div>
            <span className="eyebrow">
              <Icon name="lock" size={12} />
              Shielded on both ends
            </span>
            <h1>Earn on Solana without showing whose money it is</h1>
            <p className="lead">
              Bring ZEC in from Zcash, or start from Solana. Your money becomes a note in a shared pool, comes out to an
              address nothing ties to you, and earns real fees through a pool everyone shares.
            </p>
            <ol className="how">
              <li>
                <span className="step-num">1</span>
                <div>
                  <strong>Sign once with a Solana wallet</strong>
                  <span>
                    Even if your money is on Zcash. The signature makes the keys your notes belong to: no transaction, no
                    SOL needed. Keep that wallet — it is how you get back in.
                  </span>
                </div>
              </li>
              <li>
                <span className="step-num">2</span>
                <div>
                  <strong>Deposit</strong>
                  <span>
                    {bridgeOff
                      ? viaNear
                        ? "Your Zcash wallet sends ZEC to a one-time address; NEAR Intents pays it out on Solana and it goes in as a note of a common size."
                        : "Shield tokens from a Solana wallet."
                      : "Your own Zcash wallet sends a shielded payment, any amount. This app only works out the memo."}
                  </span>
                </div>
              </li>
              <li>
                <span className="step-num">3</span>
                <div>
                  <strong>Hold a note</strong>
                  <span>The deposit becomes a note whose amount is hidden. Only a proof from your wallet's signature can spend it.</span>
                </div>
              </li>
              <li>
                <span className="step-num">4</span>
                <div>
                  <strong>Take it out privately</strong>
                  <span>
                    To a fresh Solana address nothing links to you{bridgeOff ? "" : ", or back to a shielded Zcash address"}. The
                    proof shows that some note was spent — never which, or how much it held.
                  </span>
                </div>
              </li>
              <li>
                <span className="step-num">5</span>
                <div>
                  <strong>Put it to work</strong>
                  <span>
                    A pool's shared position earns the market's fees. What the pool holds is public; your share of it is
                    not.
                  </span>
                </div>
              </li>
            </ol>
            <p className="small muted">
              Before you deposit, read <Link to="/trust">what you are trusting</Link>.
            </p>
          </div>
          <div className="hero-side">
            <ConnectCard onConnect={onConnect} />
            <HeroPrice federation={federation} />
            <HeroCosts federation={federation} />
          </div>
        </section>

        <Route
          legs={[
            bridgeOff
              ? {
                  where: viaNear ? "Your Zcash wallet" : "Your Solana wallet",
                  what: viaNear ? "sends ZEC through NEAR Intents, paid out on Solana to a wallet only you can sign for" : "shields tokens, in public",
                  icon: "lock",
                }
              : {
                  where: "Your Zcash wallet",
                  what: "sends one shielded payment, carrying a memo only the federation reads",
                  icon: "lock",
                },
            {
              where: "The shielded pool",
              what: "holds your note, its amount hidden, among every other note of that asset",
              icon: "layers",
              mid: true,
            },
            {
              where: "Out, or to work",
              what: bridgeOff
                ? "to a fresh Solana address, or into a shared pool"
                : "to a fresh Solana address, back to a shielded Zcash address, or into a shared pool",
              icon: "arrow",
            },
          ]}
        />

        <section className="card">
          <h2>The pool right now</h2>
          <p className="card-sub">A note hides among every other note of its asset, whatever their amounts.</p>
          <PoolCrowds holdings={holdings} />
          {bridgeOff ? null : federation ? (
            <p className="small muted pool-fees">
              Entering costs {percent(federation.entry.feeBps)} right now; exiting to Zcash{" "}
              {federation.exit.feeBps < 0
                ? `pays a ${percent(-federation.exit.feeBps)} rebate`
                : `costs ${percent(federation.exit.feeBps)}`}
              .
            </p>
          ) : (
            <p className="small muted">Waiting for the federation's published numbers…</p>
          )}
        </section>
      </>
    );
  }

  const found = holdings?.every((holding) => holding.mine !== null) ?? false;
  const count = holdings?.reduce((total, holding) => total + (holding.mine?.count ?? 0), 0) ?? 0;
  const zecHeld = holdings?.find((holding) => holding.mint.equals(MINTS.zec))?.mine?.amount ?? 0n;
  const otherTokens =
    holdings
      ?.filter((holding) => !holding.mint.equals(MINTS.zec) && (holding.mine?.amount ?? 0n) > 0n)
      .map((holding) => amountOf(holding.mint, holding.mine!.amount)) ?? [];

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={!found ? "Finding your notes from your signature…" : count === 0 ? "No notes yet" : `${plural(count, "note")} in the pool`}
        action={
          <div className="actions">
            <Link className="btn" to="/shielded">
              <Icon name="shield" size={15} />
              Shielded balance
            </Link>
            <Link className="btn secondary" to="/pools">
              Pools
            </Link>
          </div>
        }
      />

      <div className="stats">
        <Stat
          label="In the pool"
          value={found ? zec(zecHeld) : "…"}
          sub={
            otherTokens.length > 0
              ? `ZEC across ${plural(count, "note")}, plus ${otherTokens.join(" and ")}`
              : `ZEC across ${plural(count, "note")}`
          }
        />
        {!bridgeOff && (
          <Stat
            label="Fees right now"
            value={federation ? percent(federation.entry.feeBps) : "—"}
            sub={
              federation
                ? `to enter · ${
                    federation.exit.feeBps < 0 ? `${percent(-federation.exit.feeBps)} rebate` : percent(federation.exit.feeBps)
                  } to exit`
                : "waiting for the federation"
            }
          />
        )}
      </div>

      <section className="card">
        <h2>How well your notes are hidden</h2>
        <p className="card-sub">A note hides among every other note of its asset. The more there are, the harder a spend is to trace.</p>
        <PoolCrowds holdings={holdings} />
      </section>
    </>
  );
}
