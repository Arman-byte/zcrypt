import { ReactNode, Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { HashRouter, Link, NavLink, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { Connection, PublicKey } from "@solana/web3.js";
import { FederationConfig, MINTS, readFederationConfig, readLiquidityVaults, readPoolAssets } from "../api/chain";
import { IndexerClient } from "../api/indexer";
import { FederationStatus, RelayerClient, RelayerInfo } from "../api/relayer";
import { configurationProblems, demoMode, demoZcash, endpoints, obliviousSettings, playgroundMode } from "../config";
import { DEMO_WALLET_LABEL, DemoApi } from "../demo";
import { obliviousTransport } from "../api/oblivious";
import type { PlaygroundApi } from "../playground";
import { Session } from "../pool/session";
import { SANCTIONED_MESSAGE, isSanctionedSolana } from "@repo/federation/sanctions";
import { EmptyState, IconName, Icon, Mark, Notice, PageHeader, Spinner, StatusStrip } from "./components";
import { tokenOf } from "./format";
import { AssetPool } from "./AssetPool";
import { AssetHolding, Overview } from "./Overview";
import { Markets } from "./Markets";
import { NetworkPath, Trust } from "./Trust";
import { ConnectCard, WalletBox, WalletMenu } from "./Wallet";
import { WalletPicker } from "./WalletPicker";
import { DemoBanner, DemoWalletNotice } from "./DemoWallet";
import { ErrorBoundary } from "./ErrorBoundary";
import { PoolActivityBar, Pools } from "./Pools";

const PlaygroundPanel = playgroundMode ? lazy(() => import("./Playground").then((module) => ({ default: module.Playground }))) : null;

/// How this build reaches the relayer and the indexer.
const transport = (() => {
  const settings = obliviousSettings();
  return settings ? obliviousTransport(settings) : null;
})();
const relayer = new RelayerClient(transport?.relayerUrl ?? endpoints.relayerUrl, transport?.fetch);
const indexer = new IndexerClient(transport?.indexerUrl ?? endpoints.indexerUrl, transport?.fetch);

const networkPaths: NetworkPath[] = [
  {
    service: "relayer",
    oblivious: transport !== null,
    detail: transport
      ? `encrypted to the operator's gateway, posted to ${transport.relayUrl}`
      : "asked directly, so it sees the address this page connects from",
  },
  {
    service: "leaf indexer",
    oblivious: transport !== null,
    detail: transport
      ? `encrypted to the operator's gateway, posted to ${transport.relayUrl}`
      : "asked directly, so it sees the address this page connects from",
  },
  {
    service: "Solana RPC",
    oblivious: false,
    detail: "asked directly, and it is asked about your own wallet and each stealth wallet — it can put those beside your address",
  },
];

/// The page's own Solana reads, over one connection made on first use.
let connection: Connection | null = null;
const solana = () => (connection ??= new Connection(endpoints.solanaRpcUrl, "confirmed"));

const REFRESH_MS = 30_000;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function step<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw new Error(`${what}: ${message(err)}`);
  }
}

export function App() {
  const problems = configurationProblems();
  if (problems.length > 0) {
    return (
      <div className="page narrow">
        <PageHeader title="Not configured" subtitle="This build doesn't know where its services are." />
        <Notice tone="bad" title="Missing settings">
          <ul className="plain">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      </div>
    );
  }
  return (
    <ErrorBoundary whole>
      <HashRouter>
        <Shell />
      </HashRouter>
    </ErrorBoundary>
  );
}

function Shell() {
  const [info, setInfo] = useState<RelayerInfo | null>(null);
  const [config, setConfig] = useState<FederationConfig | null>(null);
  // The last fresh status, so a page mid-spend isn't torn down if one refresh finds it stale.
  const [lastFederation, setLastFederation] = useState<FederationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [playground, setPlayground] = useState<PlaygroundApi | null>(null);
  /// The pool's assets.
  const [assets, setAssets] = useState<{ assetId: number; mint: PublicKey }[] | null>(null);
  /// Which asset /shielded shows. Null until picked: the first one.
  const [shownAssetId, setShownAssetId] = useState<number | null>(null);
  const shownAsset = assets?.find((asset) => asset.assetId === shownAssetId) ?? assets?.[0] ?? null;
  const [pickerOpen, setPickerOpen] = useState(false);
  /// Why the session just ended under the user, when the wallet ended it.
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const location = useLocation();
  /// Each asset's crowd and this wallet's share of it, for the Overview.
  const [holdings, setHoldings] = useState<AssetHolding[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      const nextInfo = await step("relayer", () => relayer.info());
      setInfo(nextInfo);
      if (nextInfo.federation) setLastFederation(nextInfo.federation);
      const programId = await step("solana-programid", async () => new PublicKey(nextInfo.programId));
      setConfig(await step("solana-read", async () => readFederationConfig(solana(), programId)));
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (playgroundMode) void import("../playground").then(({ PlaygroundApi }) => PlaygroundApi.open().then(setPlayground));
  }, []);

  // Demo builds only: the faucet that sends test ZEC and SOL for testers.
  const [demo, setDemo] = useState<DemoApi | null>(null);
  useEffect(() => {
    if (demoMode) void DemoApi.open().then(setDemo);
  }, []);

  const autoConnected = useRef(false);
  useEffect(() => {
    if (!playgroundMode || autoConnected.current) return;
    if (new URLSearchParams(window.location.search).get("wallet") !== "playground") return;
    autoConnected.current = true;
    void import("../playground")
      .then(async ({ loadPlaygroundWallet }) => setSession(await Session.open(await loadPlaygroundWallet())))
      .catch((err) => setError(`playground wallet: ${message(err)}`));
  }, []);

  const programKey = info?.programId ?? null;

  // The pool's assets, read once the program id is known.
  useEffect(() => {
    if (!programKey) return;
    void readPoolAssets(solana(), new PublicKey(programKey)).then(setAssets, () => setAssets([]));
  }, [programKey]);

  const [vaultAssets, setVaultAssets] = useState<Map<number, number> | null>(null);
  const [poolAssetId, setPoolAssetId] = useState<number | null>(null);
  useEffect(() => {
    if (!programKey) return;
    const read = () =>
      readLiquidityVaults(solana(), new PublicKey(programKey)).then(
        (vaults) => setVaultAssets(new Map(vaults.map((vault) => [vault.vaultId, vault.assetId]))),
        () => setVaultAssets((known) => known ?? new Map())
      );
    void read();
    const timer = setInterval(() => void read(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [programKey]);

  const assetKey = JSON.stringify(assets?.map((asset) => [asset.assetId, asset.mint.toBase58()]) ?? null);
  const readHoldings = useCallback(async () => {
    const listed = JSON.parse(assetKey) as [number, string][] | null;
    if (!listed || !programKey) return;
    try {
      const totals = new Map((await indexer.assets()).map((summary) => [summary.assetId, summary.total]));
      const base = listed.map(([assetId, mint]) => ({ assetId, mint: new PublicKey(mint), total: totals.get(assetId) ?? 0, mine: null }));
      setHoldings(base);
      if (!session) return;
      const programId = new PublicKey(programKey);
      const found: AssetHolding[] = [];
      for (const holding of base) {
        const { notes } = await session.notesInAsset(holding.assetId, indexer, programId);
        const unspent = notes.filter((note) => !note.spent && note.type === 0 && BigInt(note.amount) > 0n);
        found.push({
          ...holding,
          mine: { count: unspent.length, amount: unspent.reduce((sum, note) => sum + BigInt(note.amount), 0n) },
        });
      }
      setHoldings(found);
    } catch (err) {
      setError(`indexer: ${message(err)}`);
    }
  }, [assetKey, programKey, session]);

  useEffect(() => {
    void readHoldings();
  }, [readHoldings]);

  const federation = info?.federation ?? null;
  const network =
    endpoints.networkLabel ||
    (playground
      ? playground.zcashNetwork === "off"
        ? "Solana localnet · no Zcash"
        : `Zcash ${playground.zcashNetwork} · Solana localnet`
      : null);
  const connection = transport
    ? {
        label: "through a privacy relay",
        detail:
          `Requests to the relayer and the indexer are encrypted to the operator's gateway and posted to ` +
          `${transport.relayUrl}, which sees your address but not the request. Reads from Solana still go out directly.`,
      }
    : playgroundMode
      ? { label: "local services", detail: "The playground's services on this machine." }
      : { label: "direct connection", detail: "The operator's servers can see your IP address. A relay or the onion address hides it." };

  const forget = useCallback(() => {
    // The worker forgets the seed too, not only the screen.
    void session?.close();
    setSession(null);
    setHoldings((known) => known?.map((holding) => ({ ...holding, mine: null })) ?? null);
  }, [session]);

  useEffect(() => {
    if (!session?.signer.watchAccount) return;
    return session.signer.watchAccount((reason) => {
      forget();
      setAccountNotice(
        reason === "switched"
          ? "Your wallet switched to another account, so this page put away the previous account's notes and keys. Connect again to use the account that's selected now."
          : "Your wallet disconnected, so this page put away its notes and keys. Connect again to carry on."
      );
    });
  }, [session, forget]);

  const startSession = (next: Session) => {
    if (isSanctionedSolana(next.signer.publicKey.toBase58())) {
      void next.close();
      setAccountNotice(SANCTIONED_MESSAGE);
      return;
    }
    setAccountNotice(null);
    setSession(next);
  };

  const gate = (title: string, purpose: string) => (
    <ConnectGate title={title} purpose={purpose} onConnect={() => setPickerOpen(true)} />
  );

  return (
    <div className="shell">
      <aside className="rail">
        <Link to="/" className="brand">
          <Mark />
          <span>
            <span className="brand-name">Zcrypt</span>
            <span className="brand-sub">ZEC · Solana</span>
          </span>
        </Link>
        <nav className="nav" aria-label="Pages">
          <div className="nav-label">Your money</div>
          <NavItem to="/" icon="grid" end>
            Overview
          </NavItem>
          <NavItem to="/shielded" icon="shield">
            Shielded balance
          </NavItem>
          <NavItem to="/pools" icon="pool">
            Pools
          </NavItem>
          <div className="nav-label">The system</div>
          <NavItem to="/markets" icon="pool">
            Markets
          </NavItem>
          <NavItem to="/trust" icon="shield">
            Trust
          </NavItem>
          {PlaygroundPanel && playground && (
            <NavItem to="/local" icon="terminal">
              Local stack
            </NavItem>
          )}
        </nav>
        <WalletBox session={session} onForget={forget} />
      </aside>

      <WalletPicker open={pickerOpen} onClose={() => setPickerOpen(false)} onSession={startSession} />

      <div className="main">
        <StatusStrip
          network={network}
          federation={federation}
          loaded={info !== null}
          connection={demoMode && !playgroundMode ? null : connection}
          action={
            session ? (
              <WalletMenu session={session} onDisconnect={forget} />
            ) : (
              <button className="btn small" onClick={() => setPickerOpen(true)}>
                Connect Wallet
              </button>
            )
          }
        />
        <main className="page">
          {demoMode && <DemoBanner zcash={playground?.zcashNetwork ?? demoZcash} />}
          {error && (
            <Notice
              tone="bad"
              title="Can't reach part of the service"
              action={
                <button className="btn secondary small" onClick={() => void refresh()}>
                  Try again
                </button>
              }
            >
              {error}
            </Notice>
          )}
          {accountNotice && (
            <Notice
              tone="neutral"
              title="Wallet changed"
              action={
                <button className="btn small" onClick={() => setPickerOpen(true)}>
                  Connect
                </button>
              }
            >
              {accountNotice}
            </Notice>
          )}
          {config?.paused && (
            <Notice tone="bad" title="The pool is paused">
              Deposits and spends are refused until the federation authority unpauses it.
            </Notice>
          )}
          {demo && session?.signer.label === DEMO_WALLET_LABEL && (
            <DemoWalletNotice demo={demo} connection={solana()} publicKey={session.signer.publicKey} onForget={forget} />
          )}
          <PoolActivityBar />

          <ErrorBoundary resetKey={location.pathname}>
          <Routes>
            <Route
              path="/"
              element={<Overview info={info} session={session} holdings={holdings} onConnect={() => setPickerOpen(true)} />}
            />
            {["/deposit", "/notes", "/notes/*", "/wallets"].map((path) => (
              <Route key={path} path={path} element={<Navigate to="/shielded" replace />} />
            ))}
            <Route path="/earn" element={<Navigate to="/pools" replace />} />
            <Route
              path="/shielded"
              element={
                !session ? (
                  gate("Shielded balance", "Your notes and their amounts are worked out from your signature.")
                ) : assets === null ? (
                  <Spinner />
                ) : assets.length === 0 ? (
                  <EmptyState icon="shield" title="No assets yet">
                    This deployment has no shielded pool yet.
                  </EmptyState>
                ) : (
                  <AssetPool
                    // Everything on the page is per asset: a switch starts it afresh.
                    key={shownAsset!.assetId}
                    session={session}
                    connection={solana()}
                    programId={new PublicKey(programKey!)}
                    indexer={indexer}
                    asset={shownAsset!}
                    relayer={relayer}
                    compliancePublicKey={config ? Uint8Array.from(config.complianceViewingPubkey) : null}
                    relayerKey={info ? new PublicKey(info.relayer) : null}
                    fee={BigInt(
                      info?.fees.find((entry) => entry.assetId === shownAsset!.assetId)?.minFeeBaseUnits ?? "0"
                    )}
                    federation={federation ?? lastFederation}
                    near={info?.near ?? null}
                    playground={playground?.drivesZcash ? playground : null}
                    nearPlayground={playground?.oneClickManagerPubkey ? playground : null}
                    demo={demo}
                    switcher={
                      assets.length > 1 && (
                        <div className="tabs asset-tabs" role="tablist" aria-label="Asset">
                          {assets.map((asset) => (
                            <button
                              key={asset.assetId}
                              role="tab"
                              aria-selected={asset.assetId === shownAsset!.assetId}
                              className={asset.assetId === shownAsset!.assetId ? "tab selected" : "tab"}
                              onClick={() => setShownAssetId(asset.assetId)}
                            >
                              {tokenOf(asset.mint).label}
                            </button>
                          ))}
                        </div>
                      )
                    }
                  />
                )
              }
            />
            {["/pools", "/pools/:vaultId"].map((path) => (
              <Route
                key={path}
                path={path}
                element={
                  !session ? (
                    gate("Pools", "Your position is worked out from your wallet's signature, like your notes.")
                  ) : assets === null ? (
                    <Spinner />
                  ) : assets.length === 0 ? (
                    <EmptyState icon="pool" title="No pools yet">
                      This deployment has no hidden-value pool, so there is nothing to provide liquidity from.
                    </EmptyState>
                  ) : (
                    <PoolsByAsset
                      assets={assets}
                      vaultAssets={vaultAssets}
                      chosen={poolAssetId}
                      onChoose={setPoolAssetId}
                      render={(asset, switcher) => (
                        <Pools
                          // A fresh page per asset: its notes and vaults are that asset's.
                          key={asset.assetId}
                          session={session}
                          connection={solana()}
                          programId={new PublicKey(programKey!)}
                          indexer={indexer}
                          asset={asset}
                          switcher={switcher}
                          relayer={relayer}
                          compliancePublicKey={config ? Uint8Array.from(config.complianceViewingPubkey) : null}
                          operatorKey={config?.operator ?? null}
                          markets={(federation ?? lastFederation)?.markets ?? []}
                        />
                      )}
                    />
                  )
                }
              />
            ))}
            <Route
              path="/markets"
              element={<Markets federation={federation ?? lastFederation} updatedAt={(federation ?? lastFederation)?.updatedAt ?? null} />}
            />
            <Route path="/liquidity" element={<Navigate to="/markets" replace />} />
            <Route path="/trust" element={<Trust info={info} config={config} network={networkPaths} />} />
            {PlaygroundPanel && (
              <Route
                path="/local"
                element={
                  playground ? (
                    <Suspense fallback={null}>
                      <PlaygroundPanel
                        playground={playground}
                        onMined={() => {
                          void refresh();
                          void readHoldings();
                        }}
                      />
                    </Suspense>
                  ) : (
                    <Navigate to="/" replace />
                  )
                }
              />
            )}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}

function PoolsByAsset({
  assets,
  vaultAssets,
  chosen,
  onChoose,
  render,
}: {
  assets: { assetId: number; mint: PublicKey }[];
  vaultAssets: Map<number, number> | null;
  chosen: number | null;
  onChoose: (assetId: number) => void;
  render: (asset: { assetId: number; mint: PublicKey }, switcher: ReactNode) => ReactNode;
}) {
  const { vaultId } = useParams();
  // A pool's own page can't pick its asset until the vaults are read.
  if (vaultId !== undefined && vaultAssets === null) return <Spinner />;
  const zecFirst = [...assets].sort((a, b) => Number(b.mint.equals(MINTS.zec)) - Number(a.mint.equals(MINTS.zec)));
  const withPools = zecFirst.filter((asset) => [...(vaultAssets?.values() ?? [])].includes(asset.assetId));
  const listed = withPools.length > 0 ? withPools : zecFirst.slice(0, 1);
  const ofVault = vaultId === undefined ? undefined : vaultAssets?.get(Number(vaultId));
  const asset =
    (ofVault === undefined ? undefined : assets.find((candidate) => candidate.assetId === ofVault)) ??
    listed.find((candidate) => candidate.assetId === chosen) ??
    listed[0];
  const switcher =
    vaultId === undefined && listed.length > 1 ? (
      <div className="tabs asset-tabs" role="tablist" aria-label="Deposit asset">
        {listed.map((candidate) => (
          <button
            key={candidate.assetId}
            role="tab"
            aria-selected={candidate.assetId === asset.assetId}
            className={candidate.assetId === asset.assetId ? "tab selected" : "tab"}
            onClick={() => onChoose(candidate.assetId)}
          >
            {tokenOf(candidate.mint).label}
          </button>
        ))}
      </div>
    ) : null;
  return <>{render(asset, switcher)}</>;
}

function NavItem({ to, icon, children, end, badge }: { to: string; icon: IconName; children: ReactNode; end?: boolean; badge?: number }) {
  const bringIntoView = (link: HTMLAnchorElement | null) => {
    if (link?.classList.contains("active")) link.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  return (
    <NavLink to={to} end={end} ref={bringIntoView}>
      <Icon name={icon} size={16} />
      <span>{children}</span>
      {badge ? <span className="badge">{badge}</span> : null}
    </NavLink>
  );
}

function ConnectGate({ title, purpose, onConnect }: { title: string; purpose: string; onConnect: () => void }) {
  return (
    <>
      <PageHeader title={title} subtitle={purpose} />
      <div className="gate">
        <ConnectCard onConnect={onConnect} />
      </div>
    </>
  );
}
