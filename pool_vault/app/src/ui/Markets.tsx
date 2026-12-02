// The venues this bridge stands on — NOT somewhere the user puts money.


import { FederationStatus, MarketSnapshot, zcashBridgeOff } from "../api/relayer";
import { Link } from "react-router-dom";
import { Icon, Notice, PageHeader, PairMark } from "./components";
import { Copy } from "./Copy";
import { ago, invertPrice, priceDecimal, tokenUnits } from "./format";

export function Markets({ federation, updatedAt }: { federation: FederationStatus | null; updatedAt: number | null }) {
  const markets = (federation?.markets ?? []).map(zecFirst);
  /// Without the Zcash bridge no exit is swapped here: only the vaults use them.
  const bridgeOff = zcashBridgeOff(federation);

  return (
    <>
      <PageHeader
        title="Markets"
        subtitle="The pools your liquidity earns in."
        action={
          <Link className="btn small" to="/pools">
            Provide liquidity
          </Link>
        }
      />

      <Notice tone="neutral" icon={<Icon name="pool" size={16} />} title="How you get into one of these">
        Through a vault, on <Link to="/pools">Pools</Link>. You deposit from your shielded balance; the vault holds one
        position in the pool and you hold a private share of it. Deposits and withdrawals are netted together each window, so the pool
        sees one liquidity provider, never you.
        {bridgeOff ? null : " The same pools are where the federation swaps an exit taken in SOL or USDC."}
      </Notice>

      {markets.length === 0 ? (
        <Notice tone="neutral" icon={<Icon name="layers" size={16} />} title="No prices to show right now">
          The federation publishes these pools with the rest of its status, and there is nothing fresh from it at the
          moment. The pools themselves are unaffected — this page simply has nothing to report until it publishes again.
        </Notice>
      ) : (
        <section className="card flush">
          <div className="market-head">
            <span>Pair</span>
            <span>Price</span>
            <span>Fee</span>
            <span>Depth</span>
          </div>
          {markets.map((market) => (
            <PoolRow key={`${market.venue}-${market.address}`} market={market} />
          ))}
          {updatedAt !== null && (
            <p className="pool-foot small muted">
              Read from chain by the federation, {ago(Date.now() / 1000 - updatedAt)}. Every figure here is public on
              chain; it travels with the rest of its status so that looking at it costs you nothing.
            </p>
          )}
        </section>
      )}

      <div className="grid-2">
        <section className="card">
          <div className="card-title">
            <Icon name="arrow" size={15} />
            What these pools do here
          </div>
          <ul className="bullets">
            <li>
              <b>Your liquidity earns here.</b> Each vault holds a position in one of these pools and earns the fee shown
              on every trade that passes through its range — see <Link to="/pools">Pools</Link>.
            </li>
            <li>
              <b>Three pairs for now:</b> ZEC/USDC, ZEC/SOL and SOL/USDC. More will open later.
            </li>
            {!bridgeOff && (
              <li>
                An exit taken in <b>SOL</b> or <b>USDC</b> is filled on one of them after the payout settles, and the
                federation rebalances its stock across them — so these prices also decide what an exit is worth.
              </li>
            )}
            <li>
              <b>USDC is the dollar here.</b> Dollars on Solana are tokens, and USDC has the deepest markets, so every
              dollar price on this site is a USDC price.
            </li>
            <li>
              <b>Check the address, not the name.</b> Several copycat "ZEC" tokens trade on Solana, so wrapped ZEC is
              identified by its mint. Each pool's address is listed above.
            </li>
          </ul>
        </section>

        <section className="card">
          <div className="card-title">
            <Icon name="lock" size={15} />
            Why you go through a vault
          </div>
          <p className="fine muted small">
            A position on Orca is a public account with an owner, a price range and a size, and every add, remove and
            fee collection is public. Opened from your own wallet, it would show everyone what you hold and when you move
            it.
          </p>
          <p className="fine muted small" style={{ marginTop: 10 }}>
            A vault avoids that. It holds one position for everyone, you hold your share as a shielded note, and each
            window's deposits and withdrawals net into a single move — so the pool sees one provider and one net flow.
          </p>
        </section>
      </div>
    </>
  );
}

/// A pool with ZEC as its base, the way the vaults name their pairs.
function zecFirst(market: MarketSnapshot): MarketSnapshot {
  if (market.quote.symbol !== "ZEC") return market;
  return {
    ...market,
    base: market.quote,
    quote: market.base,
    price: invertPrice(market.price),
    baseReserve: market.quoteReserve,
    quoteReserve: market.baseReserve,
  };
}

function PoolRow({ market }: { market: MarketSnapshot }) {
  const pair = `${market.base.symbol}/${market.quote.symbol}`;
  return (
    <div className="market-row">
      <div className="market-pair">
        <PairMark base={market.base.symbol} quote={market.quote.symbol} />
        <div>
          <div className="pool-name">{pair}</div>
          <div className="small muted">{market.venue}</div>
        </div>
      </div>

      <div className="pool-price">
        <div className="mono">
          1 {market.base.symbol} = {priceDecimal(market.price)} {market.quote.symbol}
        </div>
        <div className="small muted mono">
          1 {market.quote.symbol} = {priceDecimal(invertPrice(market.price))} {market.base.symbol}
        </div>
      </div>

      <div className="pool-fee mono">{(market.feeBps / 100).toFixed(2)}%</div>

      <div className="pool-depth">
        {market.baseReserve === null && market.quoteReserve === null ? (
          <span className="small muted">not published</span>
        ) : (
          <>
            <div className="mono">{tokenUnits(market.baseReserve, market.base.decimals)} {market.base.symbol}</div>
            <div className="small muted mono">{tokenUnits(market.quoteReserve, market.quote.decimals)} {market.quote.symbol}</div>
            <DepthBar market={market} />
          </>
        )}
      </div>

      {/* The pool account itself, so the pair above can be checked rather than believed. */}
      <div className="pool-address small muted">
        <span className="mono wrap">{market.address}</span>
        <Copy text={market.address} />
      </div>
    </div>
  );
}

/// Which way the pool leans, with both sides valued in the quote token.
function DepthBar({ market }: { market: MarketSnapshot }) {
  if (market.baseReserve === null || market.quoteReserve === null) return null;
  // Everything in the quote's own base units, at the published price.
  const price = market.price.split(".");
  const priceScale = 10n ** BigInt(price[1]?.length ?? 0);
  const scaledPrice = BigInt(`${price[0]}${price[1] ?? ""}`);
  const decimalGap = 10n ** BigInt(Math.abs(market.quote.decimals - market.base.decimals));
  const baseInQuote =
    market.quote.decimals >= market.base.decimals
      ? (BigInt(market.baseReserve) * scaledPrice * decimalGap) / priceScale
      : (BigInt(market.baseReserve) * scaledPrice) / (priceScale * decimalGap);
  const quote = BigInt(market.quoteReserve);
  const total = baseInQuote + quote;
  if (total === 0n) return null;
  const basePercent = Number((baseInQuote * 1000n) / total) / 10;
  return (
    <div
      className="depth-bar"
      role="img"
      aria-label={`${basePercent.toFixed(0)}% of this pool's value is ${market.base.symbol}`}
    >
      <span className="base" style={{ width: `${basePercent}%` }} />
      <span className="quote" style={{ width: `${100 - basePercent}%` }} />
    </div>
  );
}
