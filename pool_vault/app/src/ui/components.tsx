import { Fragment, ReactNode, useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { FederationStatus, zcashBridgeOff } from "../api/relayer";
import { Tone, ago, crowd, percent, plural } from "./format";

const ICONS = {
  lock: (
    <>
      <rect x="4" y="11" width="16" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  arrow: (
    <>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </>
  ),
  alert: (
    <>
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 1 0-2.3 5.7" />
      <path d="M20 4v7h-7" />
    </>
  ),
  wallet: (
    <>
      <rect x="3" y="6" width="18" height="14" rx="2" />
      <path d="M3 10h18" />
      <path d="M16 15h2" />
    </>
  ),
  grid: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v11" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 20h14" />
    </>
  ),
  layers: (
    <>
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 13 9 5 9-5" />
    </>
  ),
  shield: <path d="M12 3 5 6v6c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9V6l-7-3Z" />,
  terminal: (
    <>
      <path d="m5 8 4 4-4 4" />
      <path d="M12 16h7" />
    </>
  ),
  /// Two overlapping pools of liquidity.
  pool: (
    <>
      <ellipse cx="9" cy="9" rx="6" ry="3.4" />
      <path d="M3 9v3.5c0 1.9 2.7 3.4 6 3.4s6-1.5 6-3.4V9" />
      <path d="M15 12c2.9.4 6 1.7 6 3.3 0 1.9-2.7 3.4-6 3.4-2.1 0-4-.6-5.1-1.5" />
    </>
  ),
  close: (
    <>
      <path d="m6 6 12 12" />
      <path d="m18 6-12 12" />
    </>
  ),
  chevron: <path d="m6 9 6 6 6-6" />,
  swap: (
    <>
      <path d="M7 4 3 8l4 4" />
      <path d="M3 8h14" />
      <path d="m17 20 4-4-4-4" />
      <path d="M21 16H7" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a1 1 0 0 1 1-1h10" />
    </>
  ),
  power: (
    <>
      <path d="M12 3v8" />
      <path d="M6.3 6.8a8 8 0 1 0 11.4 0" />
    </>
  ),
  external: (
    <>
      <path d="M14 4h6v6" />
      <path d="M20 4 10 14" />
      <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 14, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}

/// Two overlapping notes: one of many, which is the whole idea.
export function Mark({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 26 26" aria-hidden="true">
      <rect width="26" height="26" rx="7" fill="var(--accent)" />
      <circle cx="10.5" cy="13" r="5" fill="none" stroke="var(--accent-ink)" strokeWidth="2" />
      <circle cx="15.5" cy="13" r="5" fill="none" stroke="var(--accent-ink)" strokeWidth="2" opacity="0.5" />
    </svg>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

/// A token's initials in its own colour.
export function TokenMark({ symbol, large }: { symbol: string; large?: boolean }) {
  const known = ["zec", "sol", "usdc"].includes(symbol.toLowerCase()) ? symbol.toLowerCase() : "";
  const logo = known === "zec" ? <ZcashLogo /> : known === "sol" ? <SolanaLogo /> : known === "usdc" ? <UsdcLogo /> : null;
  if (logo) {
    return (
      <span className={`token-mark logo ${known}${large ? " lg" : ""}`} aria-hidden="true">
        {logo}
      </span>
    );
  }
  return (
    <span className={`token-mark ${known}${large ? " lg" : ""}`} aria-hidden="true">
      {symbol.slice(0, 4).toUpperCase()}
    </span>
  );
}

/// Zcash's mark: the Ⓩ, dark on its yellow disc.
function ZcashLogo() {
  return (
    <svg viewBox="0 0 32 32" width="100%" height="100%">
      <circle cx="16" cy="16" r="16" fill="#F4B728" />
      <path
        fill="#1A1A1A"
        d="M14.6 5.6h2.8v3.2H22v3.1l-7.6 10.3H22v3.2h-4.6v3h-2.8v-3H10v-3.1l7.6-10.3H10V8.8h4.6z"
      />
    </svg>
  );
}

/// Solana's mark: the three gradient bars on a black disc.
function SolanaLogo() {
  // Each mark needs its own gradient id: a page shows several at once.
  const id = `sol-${useId().replace(/:/g, "")}`;
  return (
    <svg viewBox="0 0 32 32" width="100%" height="100%">
      <circle cx="16" cy="16" r="16" fill="#000" />
      <defs>
        <linearGradient id={id} x1="360.88" y1="351.46" x2="141.21" y2="-69.29" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#00FFA3" />
          <stop offset="1" stopColor="#DC1FFF" />
        </linearGradient>
      </defs>
      <g transform="translate(8 9.6) scale(0.0402)" fill={`url(#${id})`}>
        <path d="M64.6 237.9c2.4-2.4 5.7-3.8 9.2-3.8h317.4c5.8 0 8.7 7 4.6 11.1l-62.7 62.7c-2.4 2.4-5.7 3.8-9.2 3.8H6.5c-5.8 0-8.7-7-4.6-11.1l62.7-62.7z" />
        <path d="M64.6 3.8C67.1 1.4 70.4 0 73.8 0h317.4c5.8 0 8.7 7 4.6 11.1l-62.7 62.7c-2.4 2.4-5.7 3.8-9.2 3.8H6.5c-5.8 0-8.7-7-4.6-11.1L64.6 3.8z" />
        <path d="M333.1 120.1c-2.4-2.4-5.7-3.8-9.2-3.8H6.5c-5.8 0-8.7 7-4.6 11.1l62.7 62.7c2.4 2.4 5.7 3.8 9.2 3.8h317.4c5.8 0 8.7-7 4.6-11.1l-62.7-62.7z" />
      </g>
    </svg>
  );
}

/// USDC's mark: the dollar sign between two arcs, white on Circle's blue.
function UsdcLogo() {
  return (
    <svg viewBox="0 0 2000 2000" width="100%" height="100%">
      <circle cx="1000" cy="1000" r="1000" fill="#2775CA" />
      <path
        fill="#fff"
        d="M1275 1158.33c0-145.83-87.5-195.83-262.5-216.66-125-16.67-150-50-150-108.34s41.67-95.83 125-95.83c75 0 116.67 25 137.5 87.5 4.17 12.5 16.67 20.83 29.17 20.83h66.66c16.67 0 29.17-12.5 29.17-29.16v-4.17c-16.67-91.67-91.67-162.5-187.5-170.83v-100c0-16.67-12.5-29.17-33.33-33.34h-62.5c-16.67 0-29.17 12.5-33.34 33.34v95.83c-125 16.67-204.16 100-204.16 204.17 0 137.5 83.33 191.66 258.33 212.5 116.67 20.83 154.17 45.83 154.17 112.5s-58.34 112.5-137.5 112.5c-108.34 0-145.84-45.84-158.34-108.34-4.16-16.66-16.66-25-29.16-25h-70.84c-16.66 0-29.16 12.5-29.16 29.17v4.17c16.66 104.16 83.33 179.16 220.83 200v100c0 16.66 12.5 29.16 33.33 33.33h62.5c16.67 0 29.17-12.5 33.34-33.33v-100c125-20.84 208.33-108.34 208.33-220.84z"
      />
      <path
        fill="#fff"
        d="M787.5 1595.83c-325-116.66-491.67-479.16-370.83-800 62.5-175 200-308.33 370.83-370.83 16.67-8.33 25-20.83 25-41.67V325c0-16.67-8.33-29.17-25-33.33-4.17 0-12.5 0-16.67 4.16-395.83 125-612.5 545.84-487.5 941.67 75 233.33 254.17 412.5 487.5 487.5 16.67 8.33 33.34 0 37.5-16.67 4.17-4.16 4.17-8.33 4.17-16.66v-58.34c0-12.5-12.5-29.16-25-37.5zM1229.17 295.83c-16.67-8.33-33.34 0-37.5 16.67-4.17 4.17-4.17 8.33-4.17 16.67v58.33c0 16.67 12.5 33.33 25 41.67 325 116.66 491.67 479.16 370.83 800-62.5 175-200 308.33-370.83 370.83-16.67 8.33-25 20.83-25 41.67V1700c0 16.67 8.33 29.17 25 33.33 4.17 0 12.5 0 16.67-4.16 395.83-125 612.5-545.84 487.5-941.67-75-237.5-258.34-416.67-487.5-491.67z"
      />
    </svg>
  );
}

/// The two sides of a pair, overlapping, as every venue draws them.
export function PairMark({ base, quote }: { base: string; quote: string }) {
  return (
    <span className="pair-mark" aria-hidden="true">
      <TokenMark symbol={base} />
      <TokenMark symbol={quote} />
    </span>
  );
}

export function Route({ legs }: { legs: { where: ReactNode; what: ReactNode; icon?: IconName; mid?: boolean }[] }) {
  return (
    <div className="route">
      {legs.map((leg, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <span className="route-arrow">
              <Icon name="arrow" size={15} />
            </span>
          )}
          <div className={leg.mid ? "route-leg mid" : "route-leg"}>
            <span className="route-where">
              {leg.icon && <Icon name={leg.icon} size={14} />}
              {leg.where}
            </span>
            <span className="route-what">{leg.what}</span>
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/// The current time, re-read on an interval, for "12s ago" labels.
export function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function PageHeader({
  title,
  subtitle,
  action,
  back,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  back?: { to: string; label: string };
}) {
  return (
    <div className="page-header">
      <div>
        {back && (
          <Link className="back" to={back.to}>
            <Icon name="arrow" size={13} className="flip" />
            {back.label}
          </Link>
        )}
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

export function Notice({
  tone = "neutral",
  title,
  children,
  action,
  icon,
}: {
  /// "pending": something still under way, in the place its "good" notice takes when it finishes.
  tone?: Tone | "neutral" | "pending";
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  const glyph =
    icon ??
    (tone === "pending" ? <Spinner /> : <Icon name={tone === "good" ? "check" : tone === "neutral" ? "clock" : "alert"} size={16} />);
  return (
    <div className={`notice ${tone}`} role={tone === "bad" ? "alert" : tone === "neutral" || tone === "pending" ? "status" : undefined}>
      <span className="notice-icon">{glyph}</span>
      <div className="notice-text">
        {title && <div className="notice-title">{title}</div>}
        {children && <div className="notice-body">{children}</div>}
      </div>
      {action && <div className="notice-action">{action}</div>}
    </div>
  );
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: IconName; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={20} />
      </span>
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  );
}

/// Ten segments on a scale of 50 notes: past that, more stops mattering much.
export function CrowdMeter({ total, compact = false }: { total: number; compact?: boolean }) {
  const { tone } = crowd(total);
  const filled = Math.min(10, Math.ceil(total / 5));
  return (
    <div className={compact ? "crowd compact" : "crowd"} role="img" aria-label={`${plural(total, "note")} in this pool`}>
      {Array.from({ length: 10 }, (_, index) => (
        <span key={index} className={index < filled ? `on ${tone}` : undefined} />
      ))}
    </div>
  );
}

/// One pool's crowd: how many notes yours hides among.
export function CrowdLine({ label, total, mine = 0 }: { label: ReactNode; total: number; mine?: number }) {
  const level = crowd(total);
  const counted =
    mine === 0 ? plural(total, "note") : mine === 1 ? `your note is 1 of ${total}` : `your ${mine} notes are among ${total}`;
  return (
    <div className="crowd-row">
      <div className="crowd-head">
        <span>{label}</span>
        <span className={level.tone === "good" ? "muted" : `${level.tone}-text`}>
          {counted}
          {level.tone === "good" ? "" : ` — ${level.label}`}
        </span>
      </div>
      <CrowdMeter total={total} />
      {level.tone !== "good" && mine > 0 && <div className="crowd-hint">{level.hint}</div>}
    </div>
  );
}

export function StatusStrip({
  network,
  federation,
  loaded,
  connection,
  action,
}: {
  network: string | null;
  federation: FederationStatus | null;
  loaded: boolean;
  /// Null hides it (the public demo, whose relay is the operator's own).
  connection: { label: string; detail: string } | null;
  /// Connect, or the wallet once there is one — top right, where every bridge front end puts it.
  action?: ReactNode;
}) {
  const now = useNow(5000);
  const stale = loaded && !federation;
  const bridgeOff = federation !== null && zcashBridgeOff(federation);
  return (
    <div className={stale ? "strip stale" : "strip"}>
      {network && (
        <span className="strip-item">
          <span className="dot good" />
          {network}
        </span>
      )}
      {!bridgeOff && (
        <span className="strip-item muted">
          {!loaded ? (
            "connecting…"
          ) : federation ? (
            `federation status · ${ago(now / 1000 - federation.updatedAt)}`
          ) : (
            <span className="bad-text">no fresh federation status — amounts hidden until it publishes</span>
          )}
        </span>
      )}
      {connection && (
        <span className="strip-item muted" title={connection.detail}>
          <Icon name="lock" size={12} />
          {connection.label}
        </span>
      )}
      {federation && !zcashBridgeOff(federation) && (
        <span className="strip-fees">
          entry <b>{percent(federation.entry.feeBps)}</b> · exit{" "}
          <b className={federation.exit.feeBps < 0 ? "good-text" : undefined}>{percent(federation.exit.feeBps)}</b>
        </span>
      )}
      {action && <span className="strip-action">{action}</span>}
    </div>
  );
}
