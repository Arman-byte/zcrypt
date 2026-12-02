import { ReactNode, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { Connection, PublicKey } from "@solana/web3.js";
import { IndexerClient } from "../api/indexer";
import { LiquidityVaultView, vaultRate } from "../api/chain";
import { MarketSnapshot, RelayerClient } from "../api/relayer";
import { PoolAsset, unitsFrom } from "../pool/asset_deposit";
import { readOrcaPositions, rangePrices } from "../pool/positions";
import { Session } from "../pool/session";
import { StealthHolding, moveStealthIn, stealthHoldings } from "../pool/stealth_in";
import { convertAmount, convertAt, settledHoldings, shareValue, type Returning } from "../pool/vault_ops";
import { inputFor } from "../pool/vault_plan";
import { TxSignatures } from "./Signatures";
import { dismissPoolActivity, poolActivityRunning, runPoolActivity, usePoolActivity } from "../pool/pool_activity";
import { EmptyState, Icon, Notice, PageHeader, PairMark, Spinner, TokenMark } from "./components";
import { tokenOf } from "./format";
import { groupDigits, invertPrice, percent as feePercent, priceDecimal } from "./format";
import { useAssetNotes } from "./useAssetNotes";

/// Above this share of a pool, the page says your amount is close to public.
const THIN_SHARE = 0.5;

/// Orca's withdraw shortcuts.
const WITHDRAW_STEPS = [25, 50, 75, 100] as const;

/// What the page reads about one pool's market, beyond the vault account.
interface PoolMarket {
  base: { symbol: string; decimals: number };
  quote: { symbol: string; decimals: number };
  feeBps: number | null;
  /// The Orca pool's own liquidity, in dollars — Orca's "Liquidity".
  poolLiquidity: number | null;
  /// The range and the price, as exact decimals — quote per base.
  range: { lower: string; upper: string; current: string; inRange: boolean } | null;
  usdPerBase: number | null;
  held: { a: bigint; b: bigint } | null;
  owed: { a: bigint; b: bigint } | null;
}

export function Pools({
  session,
  connection,
  programId,
  indexer,
  asset,
  relayer,
  compliancePublicKey,
  operatorKey,
  markets,
  switcher,
}: {
  session: Session;
  connection: Connection;
  programId: PublicKey;
  indexer: IndexerClient;
  asset: PoolAsset;
  relayer: RelayerClient;
  compliancePublicKey: Uint8Array | null;
  operatorKey: PublicKey | null;
  markets: MarketSnapshot[];
  /// Picks which deposit asset's pools are listed, when there is a choice.
  switcher?: ReactNode;
}) {
  const { vaultId } = useParams();
  const { notes, leaves, vaults, scanning, scanError, scan } = useAssetNotes({
    session,
    connection,
    programId,
    indexer,
    assetId: asset.assetId,
  });
  const [market, setMarket] = useState<Record<number, PoolMarket>>({});

  // Each pool's market: its range as prices, where it trades, and what its position holds.
  const marks = vaults.map((vault) => `${vault.vaultId}:${vault.window}:${vault.deployed}`).join(",");
  useEffect(() => {
    let live = true;
    void Promise.all(
      vaults.map(async (vault) => [vault.vaultId, await readPoolMarket(connection, vault, markets, asset.mint)] as const)
    ).then((entries) => live && setMarket(Object.fromEntries(entries)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marks, markets.length, connection.rpcEndpoint, asset.mint]);

  const activity = usePoolActivity();
  const finished = activity?.outcome ?? null;
  useEffect(() => {
    if (finished) scan().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished]);

  const unspent = useMemo(() => (notes ?? []).filter((note) => !note.spent && BigInt(note.amount) > 0n), [notes]);
  const returning = activity?.returning ?? null;
  const settling = settledHoldings(unspent, returning, vaults.find((vault) => vault.vaultId === returning?.vaultId) ?? null);
  const counted = unspent.filter((note) => !settling.skip.has(note.leafIndex));
  const balance = counted.filter((note) => note.type === 0).reduce((sum, note) => sum + BigInt(note.amount), 0n) + settling.balanceExtra;
  const sharesIn = (id: number) =>
    counted.filter((note) => note.type === id).reduce((sum, note) => sum + BigInt(note.amount), 0n) +
    (returning?.vaultId === id ? settling.sharesExtra : 0n);

  // ZEC in your stealth wallets — public, outside the pool, but yours to move in.
  const [stealth, setStealth] = useState<StealthHolding[]>([]);
  const walletIndices = (notes ?? [])
    .filter((note) => note.spent)
    .map((note) => note.leafIndex)
    .join(",");
  useEffect(() => {
    if (walletIndices === "") return setStealth([]);
    void stealthHoldings(session, connection, asset, walletIndices.split(",").map(Number))
      .then(setStealth)
      .catch(() => setStealth([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, asset.mint, walletIndices, notes]);
  const stealthHeld = stealth.reduce((sum, entry) => sum + entry.held, 0n);

  async function bringIn(onStatus: (status: string) => void): Promise<string[]> {
    let tree = leaves;
    const signatures: string[] = [];
    for (const [i, wallet] of stealth.entries()) {
      const prefix = stealth.length > 1 ? `Wallet ${i + 1} of ${stealth.length}: ` : "";
      const signature = await moveStealthIn({
        session,
        connection,
        programId,
        asset,
        leaves: tree.leaves,
        notesHex: tree.notesHex,
        wallet,
        onStatus: (status) => onStatus(prefix + status),
      });
      signatures.push(signature);
      // The next proof needs the tree with this note in it.
      tree = await scan();
    }
    if (stealth.length === 0) await scan();
    return signatures;
  }

  const header = (
    <PageHeader
      title="Pools"
      subtitle="Provide liquidity on Orca from your shielded balance. The market sees the pool; nobody sees you."
      action={
        <div className="actions">
          {switcher}
          <button className="btn secondary small" onClick={() => void scan().catch(() => undefined)} disabled={scanning}>
            <Icon name="refresh" className={scanning ? "spin" : undefined} />
            {scanning ? "Scanning…" : "Rescan"}
          </button>
        </div>
      }
    />
  );

  if (notes === null && vaults.length === 0) {
    return (
      <>
        {header}
        {scanError ? <Notice tone="bad">{scanError}</Notice> : <Spinner />}
      </>
    );
  }
  if (vaults.length === 0) {
    return (
      <>
        {header}
        <EmptyState icon="pool" title="No pools yet">
          No private pool has been opened on this deployment.
        </EmptyState>
      </>
    );
  }

  const selected = vaultId === undefined ? null : vaults.find((vault) => vault.vaultId === Number(vaultId));
  if (vaultId !== undefined && !selected) {
    return (
      <>
        {header}
        <EmptyState icon="pool" title="No such pool" action={<Link to="/pools" className="btn secondary small">All pools</Link>}>
          There is no pool {vaultId} on this deployment.
        </EmptyState>
      </>
    );
  }

  return (
    <>
      {header}
      {scanError && <Notice tone="bad">{scanError}</Notice>}
      {selected ? (
        <PoolPage
          vault={selected}
          market={market[selected.vaultId] ?? null}
          shares={sharesIn(selected.vaultId)}
          balance={balance}
          stealthHeld={stealthHeld}
          bringIn={bringIn}
          asset={asset}
          ready={compliancePublicKey !== null && operatorKey !== null && notes !== null}
          run={async (direction, target, onStatus, onReturning) =>
            convertAmount(
              {
                relayer,
                operator: operatorKey!,
                compliancePublicKey: compliancePublicKey!,
                vaultId: selected.vaultId,
                refresh: async () => {
                  const found = await scan();
                  const vault = found.vaults.find((candidate) => candidate.vaultId === selected.vaultId);
                  if (!vault) throw new Error("the pool is gone from the chain");
                  return { leaves: found.leaves, notesHex: found.notesHex, notes: found.notes, vault };
                },
                onStatus,
                onReturning,
              },
              direction,
              target
            )
          }
        />
      ) : (
        <PoolList vaults={vaults} market={market} sharesIn={sharesIn} asset={asset} />
      )}
    </>
  );
}

function PoolList({
  vaults,
  market,
  sharesIn,
  asset,
}: {
  vaults: LiquidityVaultView[];
  market: Record<number, PoolMarket>;
  sharesIn: (id: number) => bigint;
  asset: PoolAsset;
}) {
  const navigate = useNavigate();
  const held = vaults.filter((vault) => sharesIn(vault.vaultId) > 0n);
  return (
    <>
      {held.length > 0 && (
        <div className="card">
          <div className="card-title">Your positions</div>
          <div className="pool-positions">
            {held.map((vault) => (
              <PositionSummary
                key={vault.vaultId}
                vault={vault}
                market={market[vault.vaultId] ?? null}
                shares={sharesIn(vault.vaultId)}
                asset={asset}
                onOpen={() => navigate(`/pools/${vault.vaultId}`)}
              />
            ))}
          </div>
        </div>
      )}

      <div className="card flush">
        <div className="pool-table" role="table" aria-label="Pools">
          <div className="pool-row head" role="row">
            <span role="columnheader">Pool</span>
            <span role="columnheader" className="end">
              Liquidity
            </span>
            <span role="columnheader" className="end hide-narrow">
              In private pool
            </span>
            <span role="columnheader" className="end hide-narrow">
              Price
            </span>
            <span role="columnheader" className="end hide-narrow">
              Range
            </span>
            <span />
          </div>
          {vaults.map((vault) => {
            const info = market[vault.vaultId];
            const privateValue = baseAmount(vault.deployed, info?.base.decimals ?? 8);
            return (
              <div
                className="pool-row"
                role="row"
                key={vault.vaultId}
                tabIndex={0}
                onClick={() => navigate(`/pools/${vault.vaultId}`)}
                onKeyDown={(event) => event.key === "Enter" && navigate(`/pools/${vault.vaultId}`)}
              >
                <span className="pool-pair" role="cell">
                  <PairMark base={info?.base.symbol ?? tokenOf(asset.mint).label} quote={info?.quote.symbol ?? "?"} />
                  <span>
                    <b>{pairName(info)}</b>
                    <span className="pool-chips">
                      {info?.feeBps != null && <span className="fee-chip">{feePercent(info.feeBps)}</span>}
                      <span className={vault.venue === 0 ? "venue-tag orca" : "venue-tag meteora"}>
                        {vault.venue === 0 ? "Orca" : "Meteora"}
                      </span>
                    </span>
                  </span>
                </span>
                <span className="end mono" role="cell">
                  {info?.poolLiquidity != null ? usd(info.poolLiquidity) : "—"}
                </span>
                <span className="end mono hide-narrow" role="cell">
                  {info?.usdPerBase != null ? usd(privateValue * info.usdPerBase) : amountText(vault.deployed, info?.base ?? tokenFor(asset))}
                </span>
                <span className="end mono hide-narrow" role="cell">
                  {info?.range ? `${priceDecimal(info.range.current)} ${info.quote.symbol}` : "—"}
                </span>
                <span className="end hide-narrow" role="cell">
                  {info?.range ? (
                    <span className={info.range.inRange ? "range-badge in" : "range-badge out"}>
                      {info.range.inRange ? "In range" : "Out of range"}
                    </span>
                  ) : (
                    "—"
                  )}
                </span>
                <span className="end" role="cell">
                  <button
                    className="btn small"
                    onClick={(event) => {
                      event.stopPropagation();
                      navigate(`/pools/${vault.vaultId}`);
                    }}
                  >
                    Deposit
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <p className="muted small">
        Each pool owns one Orca position at one fixed price range, and everyone in it shares that position. That is
        what keeps your amount private: the market sees the pool's total, never your part of it.
      </p>
    </>
  );
}

function PositionSummary({
  vault,
  market,
  shares,
  asset,
  onOpen,
}: {
  vault: LiquidityVaultView;
  market: PoolMarket | null;
  shares: bigint;
  asset: PoolAsset;
  onOpen: () => void;
}) {
  const value = shareValue(vault, shares);
  const usdPerBase = market?.usdPerBase ?? null;
  return (
    <button className="pool-position" onClick={onOpen}>
      <PairMark base={market?.base.symbol ?? tokenOf(asset.mint).label} quote={market?.quote.symbol ?? "?"} />
      <span className="pool-position-body">
        <b>{pairName(market)}</b>
        <span className="small muted mono">
          {market?.range
            ? `${priceDecimal(market.range.lower)} – ${priceDecimal(market.range.upper)} ${market.quote.symbol}`
            : `Pool ${vault.vaultId}`}
        </span>
      </span>
      {market?.range && (
        <span className={market.range.inRange ? "range-badge in" : "range-badge out"}>
          {market.range.inRange ? "In range" : "Out of range"}
        </span>
      )}
      <span className="pool-position-value">
        <b className="mono">{amountText(value, market?.base ?? tokenFor(asset))}</b>
        {usdPerBase !== null && (
          <span className="small muted mono">{usd(baseAmount(value, market!.base.decimals) * usdPerBase)}</span>
        )}
      </span>
      <Icon name="chevron" size={14} className="muted flip-right" />
    </button>
  );
}

type Tab = "deposit" | "withdraw";

function PoolPage({
  vault,
  market,
  shares,
  balance,
  stealthHeld,
  bringIn,
  asset,
  ready,
  run,
}: {
  vault: LiquidityVaultView;
  market: PoolMarket | null;
  shares: bigint;
  balance: bigint;
  /// ZEC in your stealth wallets, which can be moved into `balance`.
  stealthHeld: bigint;
  bringIn: (onStatus: (status: string) => void) => Promise<string[]>;
  asset: PoolAsset;
  /// The federation's keys and this wallet's notes are loaded.
  ready: boolean;
  run: (
    direction: "allocate" | "redeem",
    target: bigint,
    onStatus: (status: string) => void,
    onReturning: (rest: Returning | null) => void
  ) => Promise<{ converted: bigint; produced: bigint; operations: number; signatures: string[] }>;
}) {
  const [tab, setTab] = useState<Tab>("deposit");
  const [typed, setTyped] = useState("");
  const [percent, setPercent] = useState(50);
  /// A withdrawal as an amount to receive.
  const [withdrawTyped, setWithdrawTyped] = useState("");
  const [inverted, setInverted] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const activity = usePoolActivity();
  const busy = poolActivityRunning(activity);
  const here = activity?.vaultId === vault.vaultId ? activity : null;
  const status = here?.status ?? (busy ? "Another pool operation is running." : null);
  const error = here?.outcome && "error" in here.outcome ? here.outcome.error : null;
  const done = here?.outcome && "done" in here.outcome ? here.outcome.done : null;
  const doneSignatures = here?.outcome && "done" in here.outcome ? here.outcome.signatures ?? [] : [];
  const elapsed = useElapsed(here && here.outcome === null ? here.startedAt : null);

  const base = market?.base ?? tokenFor(asset);
  const quote = market?.quote ?? { symbol: "?", decimals: 6 };
  const range = market?.range ?? null;
  const price = range ? Number(range.current) : null;
  const usdPerBase = market?.usdPerBase ?? null;
  const pair = pairName(market);
  const value = shareValue(vault, shares);
  const share = vault.totalShares > 0n ? Number(shares) / Number(vault.totalShares) : 0;
  const ratio = range
    ? depositRatio({ lower: Number(range.lower), upper: Number(range.upper), current: Number(range.current) })
    : null;

  const yours = (amount: bigint) => (vault.totalShares > 0n ? (amount * shares) / vault.totalShares : 0n);

  let amount: bigint | null = null;
  let amountProblem: string | null = null;
  let needsMove = false;
  if (typed.trim() !== "") {
    try {
      amount = unitsFrom(typed, base.decimals);
      if (amount <= 0n) amountProblem = "Enter an amount";
      else if (amount > balance + stealthHeld) amountProblem = `Insufficient ${base.symbol}`;
      else if (amount > balance) needsMove = true;
    } catch {
      amountProblem = "Enter a valid amount";
    }
  }
  const redeemRate = vault.totalShares > 0n ? vaultRate(vault, "redeem") : null;
  const positionValue = redeemRate !== null ? convertAt(shares, redeemRate) : 0n;
  let withdrawShares = percent >= 100 ? shares : (shares * BigInt(percent)) / 100n;
  let withdrawProblem: string | null = null;
  if (withdrawTyped.trim() !== "") {
    try {
      const wanted = unitsFrom(withdrawTyped, base.decimals);
      // The fewest shares that pay at least what was typed.
      const needed = redeemRate !== null ? inputFor(wanted, redeemRate) : 0n;
      if (wanted <= 0n) withdrawProblem = "Enter an amount";
      else if (needed > shares) withdrawProblem = "More than your position";
      withdrawShares = withdrawProblem === null ? needed : 0n;
    } catch {
      withdrawProblem = "Enter a valid amount";
      withdrawShares = 0n;
    }
  }
  const withdrawValue = redeemRate !== null ? convertAt(withdrawShares, redeemRate) : 0n;
  // The slider follows a typed amount, so the two never disagree.
  const shownPercent =
    withdrawTyped.trim() === "" ? percent : shares > 0n ? Math.min(100, Math.round(Number((withdrawShares * 1000n) / shares) / 10)) : 0;
  const pickPercent = (value: number) => {
    setWithdrawTyped("");
    setPercent(value);
  };
  const afterPerformanceFee = (amount: bigint) => (amount * BigInt(10_000 - vault.performanceFeeBps)) / 10_000n;

  function moveIn() {
    const moving = stealthHeld;
    void runPoolActivity({ vaultId: vault.vaultId, pair, kind: "move-in" }, async (onStatus) => {
      const signatures = await bringIn(onStatus);
      return {
        done: `Moved ${amountText(moving, base)} from your stealth wallet into your shielded balance. You can deposit it now.`,
        signatures,
      };
    });
  }

  function go(direction: "allocate" | "redeem", target: bigint) {
    void runPoolActivity(
      { vaultId: vault.vaultId, pair, kind: direction === "allocate" ? "deposit" : "withdraw" },
      async (onStatus, onReturning) => {
        const result = await run(direction, target, onStatus, onReturning);
        setTyped("");
        setWithdrawTyped("");
        setConfirmClose(false);
        const done =
          direction === "allocate"
            ? `Deposited ${amountText(result.converted, base)} into ${pair}. It enters the Orca position at the pool's ` +
              "next window, alongside everyone else's."
            : `Withdrew ${amountText(result.produced, base)} to your shielded balance.`;
        return { done, signatures: result.signatures };
      }
    );
  }

  // Flipped, the range's ends swap: the lowest ZEC price is the highest price of USDC in ZEC.
  const shown = (value: string) => priceDecimal(inverted ? invertPrice(value) : value);
  const priceUnit = inverted ? `${base.symbol} per ${quote.symbol}` : `${quote.symbol} per ${base.symbol}`;
  const [minShown, maxShown] = range ? (inverted ? [range.upper, range.lower] : [range.lower, range.upper]) : ["0", "0"];

  return (
    <div className="pool-page">
      <div className="pool-head">
        <Link to="/pools" className="back">
          <Icon name="chevron" size={13} className="flip-left" />
          All pools
        </Link>
        <div className="pool-title">
          <PairMark base={base.symbol} quote={quote.symbol} />
          <h2>{pair}</h2>
          {market?.feeBps != null && <span className="fee-chip">{feePercent(market.feeBps)}</span>}
          <span className={vault.venue === 0 ? "venue-tag orca" : "venue-tag meteora"}>
            {vault.venue === 0 ? "Orca" : "Meteora"}
          </span>
        </div>
        {range && (
          <button className="price-toggle mono" onClick={() => setInverted((now) => !now)} title="Flip the price">
            {inverted
              ? `1 ${quote.symbol} = ${shown(range.current)} ${base.symbol}`
              : `1 ${base.symbol} = ${shown(range.current)} ${quote.symbol}`}
            <Icon name="swap" size={13} />
          </button>
        )}
      </div>

      <div className="pool-stats">
        <Stat label="Liquidity" value={market?.poolLiquidity != null ? usd(market.poolLiquidity) : "—"} sub="the whole Orca pool" />
        <Stat
          label="In this private pool"
          value={amountText(vault.deployed, base)}
          sub={usdPerBase !== null ? usd(baseAmount(vault.deployed, base.decimals) * usdPerBase) : undefined}
        />
        <Stat
          label="Your position"
          value={shares > 0n ? amountText(value, base) : "—"}
          sub={shares > 0n && usdPerBase !== null ? usd(baseAmount(value, base.decimals) * usdPerBase) : undefined}
        />
        <Stat label="Your share" value={shares > 0n ? `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}%` : "—"} sub="of this private pool" />
      </div>

      {error && (
        <Notice tone="bad">
          {error}{" "}
          <button className="link-button" onClick={dismissPoolActivity}>Dismiss</button>
        </Notice>
      )}
      {status && (
        <Notice tone="neutral">
          <Spinner /> {status}
          {elapsed !== null && <span className="muted mono"> · {elapsed}</span>}
          <div className="small muted">You can leave this page — it keeps going. Closing the tab stops it.</div>
        </Notice>
      )}
      {done && (
        <Notice tone="good" title="Done">
          {done}{" "}
          <button className="link-button" onClick={dismissPoolActivity}>Dismiss</button>
          <TxSignatures signatures={doneSignatures} />
        </Notice>
      )}

      <div className="pool-grid">
        <div className="pool-main">
          <div className="card">
            <div className="card-title">
              Price range
              {range && (
                <span className={range.inRange ? "range-badge in" : "range-badge out"}>
                  {range.inRange ? "In range" : "Out of range"}
                </span>
              )}
            </div>
            {range ? (
              <>
                <div className="range-boxes">
                  <PriceBox label="Min price" value={shown(minShown)} unit={priceUnit} />
                  <PriceBox label="Current price" value={shown(range.current)} unit={priceUnit} accent />
                  <PriceBox label="Max price" value={shown(maxShown)} unit={priceUnit} />
                </div>
                <RangeBar lower={Number(range.lower)} upper={Number(range.upper)} current={Number(range.current)} />
                <p className="muted small">
                  {range.inRange
                    ? `The price is inside the range, so the position earns ${market?.feeBps != null ? feePercent(market.feeBps) : "the pool's fee"} of every trade that crosses it.`
                    : "The price is outside the range, so the position earns nothing until it comes back."}{" "}
                  The range is fixed for this pool: a range of your own would be a position of your own, and its amount
                  would be public.
                </p>
              </>
            ) : (
              <p className="muted small">
                <Spinner /> Reading the pool…
              </p>
            )}
          </div>

          {shares > 0n && (
            <div className="card">
              <div className="card-title">Your position</div>
              <div className="position-grid">
                <div>
                  <div className="stat-label">Balance</div>
                  <div className="position-value mono">{amountText(value, base)}</div>
                  {usdPerBase !== null && <div className="stat-sub mono">{usd(baseAmount(value, base.decimals) * usdPerBase)}</div>}
                </div>
                <div>
                  <div className="stat-label">Holding</div>
                  {market?.held ? (
                    <div className="position-tokens mono">
                      <span>
                        {amountText(yours(market.held.a), base)}
                      </span>
                      <span>
                        {amountText(yours(market.held.b), quote)}
                      </span>
                    </div>
                  ) : (
                    <div className="stat-sub">Waiting to enter the market</div>
                  )}
                </div>
                <div>
                  <div className="stat-label">Fees earned</div>
                  {market?.owed ? (
                    <div className="position-tokens mono">
                      <span>{amountText(afterPerformanceFee(yours(market.owed.a)), base)}</span>
                      <span>{amountText(afterPerformanceFee(yours(market.owed.b)), quote)}</span>
                    </div>
                  ) : (
                    <div className="stat-sub">—</div>
                  )}
                </div>
              </div>
              <p className="muted small">
                Fees stay in the position and count toward what your shares are worth, so there is nothing to harvest:
                withdrawing pays them out with the rest.
              </p>
              <div className="actions">
                <button className="btn secondary small" disabled={busy} onClick={() => setTab("deposit")}>
                  Add liquidity
                </button>
                <button className="btn secondary small" disabled={busy} onClick={() => setTab("withdraw")}>
                  Withdraw
                </button>
                {confirmClose ? (
                  <>
                    <button className="btn small" disabled={busy || !ready} onClick={() => go("redeem", shares)}>
                      Yes, close it
                    </button>
                    <button className="btn secondary small" disabled={busy} onClick={() => setConfirmClose(false)}>
                      Keep it
                    </button>
                  </>
                ) : (
                  <button className="btn secondary small" disabled={busy} onClick={() => setConfirmClose(true)}>
                    Close position
                  </button>
                )}
              </div>
              {share > THIN_SHARE && (
                <Notice tone="bad" title="This pool is mostly you">
                  You hold {(share * 100).toFixed(0)}% of its shares, and its total is public — so most of your amount
                  is too. A pool hides your stake only when others share it.
                </Notice>
              )}
            </div>
          )}

          <div className="card">
            <div className="card-title">What the market sees</div>
            <ul className="bullets small muted">
              <li>One Orca position owned by the pool, its range, and its total — the same for everyone in it.</li>
              <li>Once a window, the net of everyone's deposits and withdrawals. Never who, never how much each.</li>
              <li>Your deposit is proved on this device and carried by the relayer among decoys; your wallet never signs it.</li>
            </ul>
          </div>
        </div>

        <div className="card pool-manage">
          <div className="tabs" role="tablist">
            {(["deposit", "withdraw"] as const).map((option) => (
              <button
                key={option}
                role="tab"
                aria-selected={tab === option}
                className={tab === option ? "tab selected" : "tab"}
                onClick={() => setTab(option)}
                disabled={busy}
              >
                {option === "deposit" ? "Deposit" : "Withdraw"}
              </button>
            ))}
          </div>

          {tab === "deposit" ? (
            <>
              <div className="token-input">
                <div className="token-input-top">
                  <span className="field-label">Amount</span>
                  <span className="field-label">
                    Balance: <span className="mono">{amountText(balance, base)}</span>
                  </span>
                </div>
                <div className="token-input-row">
                  <input
                    className="mono"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={typed}
                    disabled={busy}
                    onChange={(event) => setTyped(event.target.value)}
                    aria-label={`Amount of ${base.symbol}`}
                  />
                  <span className="earn-share">
                    <button className="earn-share-option" disabled={busy || balance === 0n} onClick={() => setTyped(decimalOf(balance / 2n, base.decimals))}>
                      HALF
                    </button>
                    <button className="earn-share-option" disabled={busy || balance + stealthHeld === 0n} onClick={() => setTyped(decimalOf(balance + stealthHeld, base.decimals))}>
                      MAX
                    </button>
                  </span>
                  <span className="token-input-symbol">
                    <TokenMark symbol={base.symbol} />
                    {base.symbol}
                  </span>
                </div>
                {stealthHeld > 0n && (
                  <div className="small muted">
                    + <span className="mono">{amountText(stealthHeld, base)}</span> in your stealth wallet, outside the
                    pool.{" "}
                    <button className="link-button" disabled={busy} onClick={moveIn}>
                      Move it in
                    </button>
                  </div>
                )}
                {amount !== null && price !== null && ratio !== null && amountProblem === null && (
                  <div className="token-input-split small muted mono">
                    ≈ {trim(baseAmount(amount, base.decimals) * ratio)} {base.symbol} +{" "}
                    {trim(baseAmount(amount, base.decimals) * (1 - ratio) * price)} {quote.symbol} in the position
                  </div>
                )}
              </div>

              {ratio !== null && (
                <div className="deposit-ratio">
                  <div className="deposit-ratio-top small">
                    <span className="field-label">Deposit ratio</span>
                    <span className="mono small">
                      {Math.round(ratio * 100)}% {base.symbol} · {100 - Math.round(ratio * 100)}% {quote.symbol}
                    </span>
                  </div>
                  <div className="deposit-ratio-bar" aria-hidden="true">
                    <span style={{ width: `${ratio * 100}%` }} />
                  </div>
                </div>
              )}

              <dl className="pool-details small">
                <Detail label="Price per share">{vault.totalShares > 0n ? (Number(vault.deployed) / Number(vault.totalShares)).toFixed(6) : "1.000000"}</Detail>
                <Detail label="Fee tier">{market?.feeBps != null ? feePercent(market.feeBps) : "—"}</Detail>
                <PoolFees vault={vault} />
                <Detail label="Enters the market">at the pool's next window</Detail>
              </dl>
              <p className="muted small">
                You deposit {base.symbol}; the pool swaps part of it into {quote.symbol} itself when it next adds to
                the position, so you don't need to hold {quote.symbol}.
              </p>
              {needsMove && (
                <p className="muted small">
                  Your shielded balance is short, so this first moves {amountText(stealthHeld, base)} from your
                  stealth wallet into it. That move is public — the wallet already was — and the deposit is a
                  second step, private like any other. Waiting a while between the two makes them harder to pair.
                </p>
              )}
              <button
                className="btn block"
                disabled={busy || !ready || amount === null || amountProblem !== null}
                onClick={() => amount !== null && (needsMove ? moveIn() : go("allocate", amount))}
              >
                {busy ? <Spinner /> : null}
                {!ready
                  ? "Loading…"
                  : amountProblem ??
                    (amount === null ? "Enter an amount" : needsMove ? `Move ${tokenOf(asset.mint).label} in from your stealth wallet` : "Deposit")}
              </button>
            </>
          ) : shares === 0n ? (
            <p className="muted small">You have no position in this pool yet. Deposit first, then withdraw any part of it here.</p>
          ) : (
            <>
              <div className="token-input">
                <div className="token-input-top">
                  <span className="field-label">Amount</span>
                  <span className="field-label">
                    Your position: <span className="mono">{amountText(positionValue, base)}</span>
                  </span>
                </div>
                <div className="token-input-row">
                  <input
                    className="mono"
                    inputMode="decimal"
                    placeholder="0.0"
                    value={withdrawTyped}
                    disabled={busy}
                    onChange={(event) => setWithdrawTyped(event.target.value)}
                    aria-label={`Amount of ${base.symbol} to withdraw`}
                  />
                  <span className="token-input-symbol">
                    <TokenMark symbol={base.symbol} />
                    {base.symbol}
                  </span>
                </div>
              </div>
              <div className="withdraw-percent">
                <span className="withdraw-percent-value mono">{shownPercent}%</span>
                <span className="field-label">of your position</span>
              </div>
              <input
                type="range"
                min={1}
                max={100}
                value={Math.max(1, shownPercent)}
                disabled={busy}
                onChange={(event) => pickPercent(Number(event.target.value))}
                className="withdraw-slider"
                aria-label="Share of your position to withdraw"
              />
              <div className="earn-quick">
                {WITHDRAW_STEPS.map((step) => (
                  <button
                    key={step}
                    className={withdrawTyped.trim() === "" && percent === step ? "earn-share-option selected" : "earn-share-option"}
                    disabled={busy}
                    onClick={() => pickPercent(step)}
                  >
                    {step === 100 ? "MAX" : `${step}%`}
                  </button>
                ))}
              </div>
              <dl className="pool-details small">
                <Detail label="You receive">
                  ≈ {amountText(withdrawValue, base)}
                  {usdPerBase !== null && <span className="muted"> · {usd(baseAmount(withdrawValue, base.decimals) * usdPerBase)}</span>}
                </Detail>
                <PoolFees vault={vault} />
                <Detail label="Arrives">in your shielded balance, at the pool's next window</Detail>
              </dl>
              <p className="muted small">
                The position's {base.symbol} and {quote.symbol} come back as {base.symbol}: the pool swaps the{" "}
                {quote.symbol} side back itself, so what you receive can differ from what you put in.
              </p>
              <button
                className="btn block"
                disabled={busy || !ready || withdrawShares === 0n || withdrawProblem !== null}
                onClick={() => go("redeem", withdrawShares)}
              >
                {busy ? <Spinner /> : null}
                {!ready ? "Loading…" : withdrawProblem ?? (withdrawShares === shares ? "Withdraw all" : "Withdraw")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card pool-stat">
      <div className="stat-label">{label}</div>
      <div className="pool-stat-value mono">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

function PriceBox({ label, value, unit, accent }: { label: string; value: string; unit: string; accent?: boolean }) {
  return (
    <div className={accent ? "price-box accent" : "price-box"}>
      <span className="field-label">{label}</span>
      <span className="price-box-value mono">{value}</span>
      <span className="field-label">{unit}</span>
    </div>
  );
}

function RangeBar({ lower, upper, current }: { lower: number; upper: number; current: number }) {
  // A little space either side, so a price just outside still shows.
  const pad = (upper - lower) * 0.25;
  const from = lower - pad;
  const to = upper + pad;
  const at = (value: number) => `${Math.min(100, Math.max(0, ((value - from) / (to - from)) * 100))}%`;
  return (
    <div className="range-bar" aria-hidden="true">
      <span className="range-bar-band" style={{ left: at(lower), width: `calc(${at(upper)} - ${at(lower)})` }} />
      <span className="range-bar-now" style={{ left: at(current) }} />
    </div>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="muted">{label}</dt>
      <dd className="mono">{children}</dd>
    </>
  );
}

async function readPoolMarket(
  connection: Connection,
  vault: LiquidityVaultView,
  markets: MarketSnapshot[],
  assetMint: PublicKey
): Promise<PoolMarket> {
  const published = markets.find((market) => market.address === vault.market.toBase58());
  // The published sides are in Orca's order: base is token A, quote token B.
  const own = { symbol: tokenOf(assetMint).label, decimals: tokenOf(assetMint).decimals };
  const sideA = published ? { symbol: published.base.symbol, decimals: published.base.decimals } : own;
  const sideB = published ? { symbol: published.quote.symbol, decimals: published.quote.decimals } : { symbol: "?", decimals: 6 };
  const baseIsA = !published || published.base.mint === assetMint.toBase58();
  const [base, quote] = baseIsA ? [sideA, sideB] : [sideB, sideA];
  // Orca's own maths stays in A/B order; only what comes out is turned round.
  const places = { a: sideA.decimals, b: sideB.decimals };
  const orient = <T,>(pair: { a: T; b: T }) => (baseIsA ? pair : { a: pair.b, b: pair.a });

  const [rangeAB, positions] = await Promise.all([
    vault.venue === 0
      ? rangePrices(connection, vault.market, { lower: vault.tickLower, upper: vault.tickUpper }, places).catch(() => null)
      : Promise.resolve(null),
    vault.venue === 0 && vault.position
      ? readOrcaPositions(connection, [vault.position], { [vault.market.toBase58()]: places }).catch(() => [])
      : Promise.resolve([]),
  ]);
  const range =
    rangeAB && !baseIsA
      ? { lower: invertPrice(rangeAB.upper), upper: invertPrice(rangeAB.lower), current: invertPrice(rangeAB.current), inRange: rangeAB.inRange }
      : rangeAB;
  const position = positions[0];
  const current = range
    ? Number(range.current)
    : published
      ? Number(baseIsA ? published.price : invertPrice(published.price))
      : null;
  // Dollars per quote token: USDC is one, SOL is read off the published SOL/USDC pool.
  const usdPerQuote =
    quote.symbol === "USDC"
      ? 1
      : (() => {
          const quoteMint = baseIsA ? published?.quote.mint : published?.base.mint;
          const dollars = markets.find((market) => market.base.mint === quoteMint && market.quote.symbol === "USDC");
          return dollars ? Number(dollars.price) : null;
        })();
  const reserves =
    published && published.baseReserve !== null && published.quoteReserve !== null
      ? orient({ a: BigInt(published.baseReserve), b: BigInt(published.quoteReserve) })
      : null;
  const poolLiquidity =
    reserves && current !== null && usdPerQuote !== null
      ? (baseAmount(reserves.a, base.decimals) * current + baseAmount(reserves.b, quote.decimals)) * usdPerQuote
      : null;
  return {
    base,
    quote,
    feeBps: published?.feeBps ?? null,
    poolLiquidity,
    range,
    usdPerBase: current !== null && usdPerQuote !== null ? current * usdPerQuote : null,
    held:
      position?.heldA !== undefined && position.heldB !== undefined
        ? orient({ a: BigInt(position.heldA), b: BigInt(position.heldB) })
        : null,
    owed: position ? orient({ a: BigInt(position.owedA), b: BigInt(position.owedB) }) : null,
  };
}

function depositRatio(range: { lower: number; upper: number; current: number }): number {
  const { lower, upper, current } = range;
  if (current <= lower) return 1;
  if (current >= upper) return 0;
  const baseValue = (1 / Math.sqrt(current) - 1 / Math.sqrt(upper)) * current;
  const quoteValue = Math.sqrt(current) - Math.sqrt(lower);
  return baseValue / (baseValue + quoteValue);
}

const tokenFor = (asset: PoolAsset) => {
  const { label, decimals } = tokenOf(asset.mint);
  return { symbol: label, decimals };
};

const pairName = (market: PoolMarket | null | undefined) => (market ? `${market.base.symbol}/${market.quote.symbol}` : "…");

const baseAmount = (units: bigint, decimals: number) => Number(units) / 10 ** decimals;

/// An amount, exact: the base units' own digits, cut to six places.
const amountText = (units: bigint, token: { symbol: string; decimals: number } | undefined) => {
  if (!token) return units.toString();
  const [whole, fraction = ""] = decimalOf(units, token.decimals).split(".");
  const kept = fraction.slice(0, 6).replace(/0+$/, "");
  return `${groupDigits(whole)}${kept ? `.${kept}` : ""} ${token.symbol}`;
};

/// An approximate figure: four significant places below one, four decimals above.
const trim = (value: number) =>
  value === 0
    ? "0"
    : Math.abs(value) < 1
      ? Number(value.toPrecision(4)).toString()
      : value.toLocaleString(undefined, { maximumFractionDigits: 4 });

const usd = (value: number) =>
  value.toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value !== 0 && Math.abs(value) < 1 ? 4 : 2,
  });

/// Base units as the decimal string an amount box takes.
function decimalOf(units: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const fraction = (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${units / scale}.${fraction}` : `${units / scale}`;
}

/// "1m 05s" since `since`, ticking every second; null when not running.
export function useElapsed(since: number | null): string | null {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (since === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [since]);
  if (since === null) return null;
  const seconds = Math.max(0, Math.floor((now - since) / 1_000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function PoolActivityBar() {
  const activity = usePoolActivity();
  const { pathname } = useLocation();
  const elapsed = useElapsed(activity && activity.outcome === null ? activity.startedAt : null);
  if (!activity || pathname === `/pools/${activity.vaultId}`) return null;
  const what =
    activity.kind === "deposit" ? `Depositing into ${activity.pair}` : activity.kind === "withdraw" ? `Withdrawing from ${activity.pair}` : "Moving funds in from your stealth wallet";
  const view = (
    <Link className="link-button" to={`/pools/${activity.vaultId}`}>
      View
    </Link>
  );
  if (activity.outcome === null) {
    return (
      <Notice tone="neutral">
        <Spinner /> {what} — {activity.status}
        {elapsed !== null && <span className="muted mono"> · {elapsed}</span>} {view}
      </Notice>
    );
  }
  const failed = "error" in activity.outcome;
  return (
    <Notice tone={failed ? "bad" : "good"}>
      {failed ? `${what} failed: ${(activity.outcome as { error: string }).error}` : (activity.outcome as { done: string }).done}{" "}
      {view} ·{" "}
      <button className="link-button" onClick={dismissPoolActivity}>
        Dismiss
      </button>
      {!failed && <TxSignatures signatures={(activity.outcome as { signatures?: string[] }).signatures ?? []} />}
    </Notice>
  );
}

/// The pool's two fees, as the program applies them.
function PoolFees({ vault }: { vault: LiquidityVaultView }) {
  return (
    <>
      <Detail label="Withdrawal fee">
        {feePercent(vault.withdrawFeeBps)}
        <span className="muted"> · stays in the pool, covers the exit</span>
      </Detail>
      <Detail label="Performance fee">{feePercent(vault.performanceFeeBps)} of trading fees earned</Detail>
    </>
  );
}
