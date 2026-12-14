import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";

import { Session } from "../pool/session";
import { IndexerClient } from "../api/indexer";
import { PoolAsset, assetDepositInstructions, depositSplit, unitsFrom } from "../pool/asset_deposit";
import { amountBeforeFee } from "@repo/scripts/pool_fees";
import { StealthHolding, moveStealthIn, stealthHoldings } from "../pool/stealth_in";
import { exitStealthViaNear } from "../pool/near_in";
import { type SentExit, exitStatus, forgetExit, rememberExit, rememberedExits } from "../pool/near_quote";
import {
  type AssetActionCard,
  type AssetFinished,
  assetActivityKey,
  assetActivityRunning,
  refuseAssetActivity,
  runAssetActivity,
  useAssetActivity,
} from "../pool/asset_activity";
import { exitFromPool, warmJoinSplitProver, withdrawFromPool } from "../pool/asset_spend";
import { zcashAddressProblem } from "../pool/zcash_address";
import { RelayerClient } from "../api/relayer";
import { encodeAssetDepositMemo } from "@repo/federation/memo";
import { confirmByPolling } from "../pool/asset_deposit";
import { poolWorker } from "../pool/prover";
import { EmptyState, Icon, Notice, PageHeader, Spinner, TokenMark } from "./components";
import { TxSignatures } from "./Signatures";
import { useAssetNotes } from "./useAssetNotes";
import { FromZcash } from "./FromZcash";
import { FromNear } from "./FromNear";
import { StandInChip } from "./DemoWallet";
import { zcashBridgeOff } from "../api/relayer";
import type { FederationStatus, NearRouteInfo } from "../api/relayer";
import { NO_ZCASH_TEST_ADDRESS, type PlaygroundApi } from "../playground";
import { type DemoApi, demoOneClickManagerPubkey } from "../demo";
import { JOIN_SPLIT_CIRCUIT } from "../config";
import { ago, amountOf, tokenOf } from "./format";
import { type RecentShield, pairingShield, rememberShield } from "../pool/recent_shields";
import { MINTS } from "../api/chain";
import { COMMON_SIZES } from "@repo/scripts/common_sizes";
import { ONE_CLICK_ON_SOLANA } from "@repo/scripts/one_click";

// Sizes suggested wherever an amount is public: a shield arriving, and a send or exit leaving.

const SOL_DEPOSIT_RESERVE = 3_000_000n;

export function AssetPool({
  session,
  connection,
  programId,
  indexer,
  asset,
  relayer,
  compliancePublicKey,
  relayerKey,
  fee,
  federation = null,
  near = null,
  playground = null,
  nearPlayground = null,
  demo = null,
  switcher = null,
}: {
  session: Session;
  connection: Connection;
  programId: PublicKey;
  indexer: IndexerClient;
  asset: PoolAsset;
  relayer: RelayerClient;
  compliancePublicKey: Uint8Array | null;
  relayerKey: PublicKey | null;
  /// What the relayer charges, in base units.
  fee: bigint;
  /// The federation's deposit address, entry fee and confirmations, for a deposit straight from Zcash.
  federation?: FederationStatus | null;
  near?: NearRouteInfo | null;
  /// The local stack, when there is one: sends and mines from here.
  playground?: PlaygroundApi | null;
  /// The local stack's fake 1Click, on regtest or testnet alike.
  nearPlayground?: PlaygroundApi | null;
  /// The testnet demo's faucet: its Zcash wallet is where a tester's exit goes.
  demo?: DemoApi | null;
  /// Picks which asset this page shows, when there is more than one.
  switcher?: ReactNode;
}) {
  const owner = session.signer.publicKey.toBase58();
  const activityKey = assetActivityKey(owner, asset.assetId);
  const activity = useAssetActivity(activityKey);
  const busy = assetActivityRunning(activity);
  const status = activity?.status ?? null;
  const error = activity?.outcome && "error" in activity.outcome ? activity.outcome.error : null;
  /// The last action that finished, with the transaction it sent.
  const finished = activity?.outcome && "finished" in activity.outcome ? activity.outcome.finished : null;
  /// The card the last action started from.
  const acting = activity?.card ?? null;
  /// The stealth wallet being re-shielded or sent home, whose row shows it.
  const reshielding = busy ? activity!.walletIndex : null;
  const refuse = (card: AssetActionCard, message: string) => refuseAssetActivity(activityKey, card, message);
  const [typed, setTyped] = useState("");
  const [held, setHeld] = useState<bigint | null>(null);
  /// The SOL pool only: plain SOL in the wallet, which a deposit wraps.
  const [nativeHeld, setNativeHeld] = useState<bigint | null>(null);
  const shieldable = (held ?? 0n) + (nativeHeld !== null && nativeHeld > SOL_DEPOSIT_RESERVE ? nativeHeld - SOL_DEPOSIT_RESERVE : 0n);
  const [payTyped, setPayTyped] = useState("");
  const [exitTo, setExitTo] = useState("");
  const [pairing, setPairing] = useState<{ kind: "withdraw" | "exit" | "near-exit"; shield: RecentShield } | null>(null);
  // Without Zcash there's no address of yours to send to: fill in a test one.
  const zcashPrefixes = playground || demo ? ["u1", "utest1", "uregtest1"] : undefined;
  const exitToDefault = nearPlayground?.zcashNetwork === "off" ? NO_ZCASH_TEST_ADDRESS : demo?.zcashAddress ?? "";
  useEffect(() => {
    if (exitToDefault) setExitTo((current) => current || exitToDefault);
  }, [exitToDefault]);
  const [depositMemo, setDepositMemo] = useState<string | null>(null);
  const [stealth, setStealth] = useState<StealthHolding[]>([]);
  /// Bumped when an action finishes, to read the stealth wallets again.
  const [stealthRead, setStealthRead] = useState(0);

  const token = tokenOf(asset.mint);
  const isZec = asset.mint.equals(MINTS.zec);
  const bridgeOff = zcashBridgeOff(federation);
  const nearExit = bridgeOff && near?.exits && ONE_CLICK_ON_SOLANA[asset.mint.toBase58()] ? near : null;
  // Both from the chain (`readPoolAssets`), so no relayer can quote others.
  const depositFeeBps = asset.depositFeeBps ?? 0;
  const withdrawFeeBps = asset.withdrawFeeBps ?? 0;

  useEffect(() => warmJoinSplitProver(), []);

  // The memo a Zcash deposit carries.
  useEffect(() => {
    void (async () => {
      const address = await session.noteAddress();
      setDepositMemo(
        encodeAssetDepositMemo({
          assetId: asset.assetId,
          notePubkey: Buffer.from(address.notePubkey, "hex"),
          viewPubkey: Buffer.from(address.viewPubkey, "hex"),
        })
      );
    })().catch(() => setDepositMemo(null));
  }, [session, asset.assetId]);

  const { notes, leaves, vaults, scanning, scanError, scan: rescan } = useAssetNotes({
    session,
    connection,
    programId,
    indexer,
    assetId: asset.assetId,
  });
  /// A rescan after an action. Its failure shows as the scan's own error.
  const scan = async () => {
    await rescan().catch(() => undefined);
  };

  useEffect(() => {
    // What this wallet could deposit.
    const read = async () => {
      try {
        const account = getAssociatedTokenAddressSync(asset.mint, session.signer.publicKey, true);
        setHeld((await getAccount(connection, account)).amount);
      } catch {
        setHeld(0n);
      }
      if (asset.mint.equals(NATIVE_MINT)) {
        setNativeHeld(BigInt(await connection.getBalance(session.signer.publicKey, "confirmed").catch(() => 0)));
      }
    };
    void read();
    const timer = setInterval(() => void read(), 15_000);
    return () => clearInterval(timer);
  }, [connection, asset.mint, session.signer.publicKey]);

  const unspentAll = useMemo(() => (notes ?? []).filter((note) => !note.spent), [notes]);
  const unspent = useMemo(
    () => unspentAll.filter((note) => note.type === 0 && BigInt(note.amount) > 0n),
    [unspentAll]
  );
  const spentIndices = useMemo(
    () => (notes ?? []).filter((note) => note.spent).map((note) => note.leafIndex),
    [notes]
  );

  useEffect(() => {
    if (spentIndices.length === 0) return setStealth([]);
    void stealthHoldings(session, connection, asset, spentIndices)
      .then(setStealth)
      .catch(() => setStealth([]));
  }, [session, connection, asset.mint, spentIndices.join(","), stealthRead]);
  const balance = useMemo(() => unspent.reduce((sum, note) => sum + BigInt(note.amount), 0n), [unspent]);

  const seenOutcome = useRef(activity?.outcome ?? null);
  useEffect(() => {
    const outcome = activity?.outcome ?? null;
    if (!outcome || outcome === seenOutcome.current) return;
    seenOutcome.current = outcome;
    if (activity!.startedAt !== null) {
      void scan();
      setStealthRead((count) => count + 1);
    }
  }, [activity?.outcome]);

  // An exit through NEAR sent before a reload: follow it again.
  useEffect(() => {
    if (busy) return;
    const exit = rememberedExits(owner, asset.assetId).pop();
    if (!exit) return;
    runAssetActivity(activityKey, { card: "stealth", walletIndex: exit.walletIndex }, ({ onStatus }) =>
      followExit(exit, onStatus)
    ).catch(() => undefined);
  }, [activityKey]);

  async function shield() {
    let amount: bigint;
    try {
      amount = unitsFrom(typed, token.decimals);
    } catch (err) {
      return refuse("shield", err instanceof Error ? err.message : String(err));
    }
    if (amount <= 0n) return refuse("shield", "enter an amount to shield");
    const { value } = depositSplit(asset, amount);
    if (value <= 0n) return refuse("shield", "that's no more than the deposit fee");
    if (nativeHeld !== null && amount > shieldable) {
      return refuse("shield", `at most ${amountOf(asset.mint, shieldable)} — the rest pays the wallet's account rent and fee`);
    }
    const signer = session.signer;
    if (!signer.signTransaction) return refuse("shield", "this wallet can't sign a transaction");
    const signTransaction = signer.signTransaction.bind(signer);

    await runAssetActivity(activityKey, { card: "shield" }, async ({ onStatus }) => {
      onStatus("Proving — this happens here, on your device.");
      const proof = await poolWorker.joinSplitProve({
        assetId: asset.assetId,
        leaves: leaves.leaves,
        notes: leaves.notesHex,
        spend: [],
        owed: "0",
        // The note is what arrives in the pool: the amount less the fee.
        depositing: value.toString(),
        signer: signer.publicKey.toBase58(),
        fee: "0",
        // Where the worker fetches the circuit from.
        circuit: JOIN_SPLIT_CIRCUIT,
      });

      onStatus("Waiting for your wallet.");
      const instructions = assetDepositInstructions({
        programId,
        depositor: signer.publicKey,
        asset,
        amount,
        proof,
        held: held ?? 0n,
      });
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const transaction = new Transaction({
        feePayer: signer.publicKey,
        blockhash,
        lastValidBlockHeight,
      }).add(...instructions);

      const signed = await signTransaction(transaction);
      const signature =
        typeof signed === "string" ? signed : await connection.sendRawTransaction(signed.serialize());
      onStatus("Confirming.");
      await confirmByPolling(connection, signature, lastValidBlockHeight);

      setTyped("");
      rememberShield({ owner, assetId: asset.assetId, amount, at: Date.now() });
      return {
        title: "Shielded",
        text: `${amountOf(asset.mint, amount)} went into the pool as a new note only your signature can open. This transaction is public: it shows your wallet shielding that amount.`,
        signature,
      };
    });
  }

  function chooseNotes(needed: bigint): number[] | null {
    const sorted = [...unspent].sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1));
    let running = 0n;
    const chosen: number[] = [];
    for (const note of sorted.slice(0, 2)) {
      chosen.push(note.leafIndex);
      running += BigInt(note.amount);
      if (running >= needed) return chosen;
    }
    return null;
  }

  async function send(kind: "withdraw" | "exit" | "near-exit", anyway = false) {
    setPairing(null);
    if (!compliancePublicKey || !relayerKey) {
      return refuse("send", "the federation's key hasn't loaded yet — try again in a moment");
    }
    let payout: bigint;
    try {
      payout = unitsFrom(payTyped, token.decimals);
    } catch (err) {
      return refuse("send", err instanceof Error ? err.message : String(err));
    }
    if (payout <= 0n) return refuse("send", "enter an amount to send");
    const zcashAddress = exitTo.trim();
    if (kind === "exit" || kind === "near-exit") {
      const problem = zcashAddressProblem(exitTo, zcashPrefixes);
      if (problem) return refuse("send", problem);
    }
    // Every kind pays `payout` out in public: to a stealth wallet, or out of the pool on its way to Zcash.
    const shield = anyway ? null : pairingShield(owner, asset.assetId, payout);
    if (shield) return setPairing({ kind, shield });

    const owed = fee + (kind === "exit" ? payout : amountBeforeFee(payout, withdrawFeeBps));
    const spend = chooseNotes(owed);
    if (!spend) {
      return refuse(
        "send",
        `your two largest notes don't cover ${amountOf(asset.mint, owed)} — a join-split spends at most two, ` +
          `so consolidate first`
      );
    }

    await runAssetActivity(activityKey, { card: "send" }, async ({ onStatus, onWallet }) => {
      onStatus("Proving — this happens here, on your device, and takes a moment.");
      const spendable = { assetId: asset.assetId, leaves: leaves.leaves, notes: leaves.notesHex, spend };
      const options = {
        compliancePublicKey,
        relayerKey,
        fee,
        owed,
        withdrawFeeBps,
        onWaiting: () => onStatus("With the relayer, waiting for its submission window. The wait is the privacy."),
      };
      if (kind === "near-exit") {
        const { destination } = await withdrawFromPool(relayer, spendable, options);
        setPayTyped("");
        await scan();
        const wallet = await waitForStealth(spend[0], destination.toBase58(), onStatus);
        onWallet(wallet.index);
        const sent = await toZcashViaNear(wallet, zcashAddress, onStatus);
        setExitTo(exitToDefault);
        return sent;
      }
      let result: AssetFinished;
      if (kind === "withdraw") {
        const { signature, destination } = await withdrawFromPool(relayer, spendable, options);
        result = {
          title: "Sent",
          text: `Paid to ${destination.toBase58()}. The change came back as a new note only your signature can open. The relayer signed this transaction, not you.`,
          signature,
        };
      } else {
        const { signature } = await exitFromPool(relayer, spendable, { ...options, zcashAddress });
        result = {
          title: "Sent",
          text: "On its way to your Zcash address. The change came back as a new note only your signature can open. The relayer signed this transaction, not you.",
          signature,
        };
      }
      setPayTyped("");
      setExitTo(exitToDefault);
      return result;
    });
  }

  async function reshield(entry: StealthHolding) {
    await runAssetActivity(activityKey, { card: "stealth", walletIndex: entry.index }, async ({ onStatus }) => {
      const signature = await moveStealthIn({
        session,
        connection,
        programId,
        asset,
        leaves: leaves.leaves,
        notesHex: leaves.notesHex,
        wallet: entry,
        onStatus,
      });
      return {
        title: "Re-shielded",
        text: `${amountOf(asset.mint, entry.held)} went back into the pool as a new note. The stealth wallet signed this transaction itself.`,
        signature,
      };
    });
  }

  /// The withdrawal lands once the federation settles it: wait for the stealth wallet to hold it.
  async function waitForStealth(
    index: number,
    destination: string,
    onStatus: (status: string) => void
  ): Promise<StealthHolding> {
    onStatus("Withdrawn. Waiting for it to settle into a one-time Solana wallet…");
    for (let attempt = 0; attempt < 120; attempt++) {
      const [found] = await stealthHoldings(session, connection, asset, [index]);
      if (found && found.destination === destination && found.held > 0n) return found;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    throw new Error(
      "The withdrawal hasn't settled after 10 minutes. When it does, it shows under \"Withdrawn, sitting in the open\" — send it to Zcash from there."
    );
  }

  async function toZcashViaNear(
    wallet: StealthHolding,
    zcashAddress: string,
    onStatus: (status: string) => void
  ): Promise<AssetFinished> {
    const { signature, quote } = await exitStealthViaNear({
      session,
      connection,
      relayer,
      mint: asset.mint,
      decimals: token.decimals,
      wallet,
      zcashAddress,
      managerPubkey: nearPlayground?.oneClickManagerPubkey ?? demoOneClickManagerPubkey,
      onStatus,
    });
    const exit: SentExit = {
      owner,
      assetId: asset.assetId,
      walletIndex: wallet.index,
      depositAddress: quote.depositAddress,
      amountIn: quote.amountIn,
      amountOutZat: quote.amountOutZat,
      signature,
      sentAt: Date.now(),
    };
    rememberExit(exit);
    return followExit(exit, onStatus);
  }

  async function followExit(exit: SentExit, onStatus: (status: string) => void): Promise<AssetFinished> {
    let state = exitStatus("PENDING_DEPOSIT");
    for (let attempt = 0; attempt < 240; attempt++) {
      try {
        state = exitStatus((await relayer.nearStatus(exit.depositAddress)).status);
      } catch {
        // Missed polls are retried; the transfer itself is already on chain.
      }
      if (state.done) break;
      onStatus(state.text);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    forgetExit(exit.depositAddress);
    if (state.failed) throw new Error(state.text);
    return {
      title: state.done ? "Sent to Zcash" : "On its way to Zcash",
      text: state.done
        ? `About ${amountOf(MINTS.zec, exit.amountOutZat)} paid out to your Zcash address through NEAR Intents, after NEAR's fee. The stealth wallet paid the Solana fee itself.`
        : `1Click has ${amountOf(asset.mint, exit.amountIn)} and is still working on it; it pays about ${amountOf(MINTS.zec, exit.amountOutZat)} to your Zcash address.`,
      signature: exit.signature,
    };
  }

  async function stealthToZcash(entry: StealthHolding) {
    const problem = zcashAddressProblem(exitTo, zcashPrefixes);
    if (problem) return refuse("stealth", problem);
    const zcashAddress = exitTo.trim();
    await runAssetActivity(activityKey, { card: "stealth", walletIndex: entry.index }, async ({ onStatus }) => {
      const sent = await toZcashViaNear(entry, zcashAddress, onStatus);
      setExitTo(exitToDefault);
      return sent;
    });
  }

  const showsCard: Record<AssetActionCard, boolean> = {
    shield: true,
    send: unspent.length > 0,
    stealth: stealth.length > 0 || acting === "stealth",
  };

  /// What the last action is doing, went wrong with or sent — inside `card` when that's where it started.
  function feedback(card: AssetActionCard) {
    if (acting !== card) return null;
    return (
      <>
        {error && <Notice tone="bad">{error}</Notice>}
        {/* A stealth wallet's row shows its own progress. */}
        {status && !(card === "stealth" && reshielding !== null) && <Notice tone="neutral">{status}</Notice>}
        {finished && (
          <Notice tone="good" title={finished.title}>
            {finished.text}
            <TxSignatures signatures={[finished.signature]} />
          </Notice>
        )}
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Shielded balance"
        subtitle="Every note here is worth whatever you chose. The chain sees commitments; the amounts are worked out on this device and stored nowhere."
        action={
          <button className="btn secondary small" onClick={() => void scan()} disabled={busy || scanning}>
            <Icon name="refresh" className={scanning ? "spin" : undefined} />
            {scanning ? "Scanning…" : "Rescan"}
          </button>
        }
      />
      {switcher}

      {scanError && <Notice tone="bad">{scanError}</Notice>}

      <div className="card">
        <div className="stat-row">
          <div>
            <div className="stat-label">Your balance</div>
            <div className="stat-value">{notes === null ? <Spinner /> : amountOf(asset.mint, balance)}</div>
          </div>
          <div>
            <div className="stat-label">Across</div>
            <div className="stat-value">{unspent.length} note{unspent.length === 1 ? "" : "s"}</div>
          </div>
        </div>
        <p className="muted small">
          Nobody else can compute this number. It is the sum of the notes this wallet's signature can open,
          out of {leaves.leaves.length} in the pool.
        </p>
      </div>

      {token.decimals > 0 && !bridgeOff && (
        <FromZcash
          memo={depositMemo}
          federation={federation}
          playground={playground}
          balance={balance}
          onRescan={scan}
          token={{ label: token.label, decimals: token.decimals, mint: asset.mint.toBase58() }}
        />
      )}

      {isZec && near && (
        <FromNear
          session={session}
          connection={connection}
          relayer={relayer}
          programId={programId}
          asset={asset}
          near={near}
          leaves={leaves.leaves}
          notesHex={leaves.notesHex}
          ready={notes !== null}
          onShielded={scan}
          playground={nearPlayground}
          demo={demo}
        />
      )}

      <div className="card">
        <h3>From a Solana wallet</h3>
        <p className="muted small">
          Your wallet and the amount you shield are <strong>public</strong>, exactly as they are in a Zcash
          shielding transaction. After that, nothing links back to this wallet.
        </p>
        <div className="token-input">
          <div className="token-input-top">
            <span className="field-label">Amount</span>
            {held !== null && (
              <span className="field-label">
                In this wallet: <span className="mono">{amountOf(asset.mint, held + (nativeHeld ?? 0n))}</span>
              </span>
            )}
          </div>
          <div className="token-input-row">
            <input
              className="mono"
              inputMode="decimal"
              placeholder="0.0"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              disabled={busy}
              aria-label={`Amount of ${token.label} to shield`}
            />
            <span className="token-input-symbol">
              <TokenMark symbol={token.label} />
              {token.label}
            </span>
          </div>
          {COMMON_SIZES[token.label] && (
            <div className="earn-quick">
              {COMMON_SIZES[token.label].map((size) => (
                <button
                  key={size}
                  className={typed.trim() === size ? "earn-share-option selected" : "earn-share-option"}
                  disabled={busy}
                  onClick={() => setTyped(size)}
                >
                  {size} {token.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {nativeHeld !== null && nativeHeld > 0n && (
          <p className="muted small">
            Up to {amountOf(asset.mint, shieldable)} can be shielded; the rest pays the fee.
          </p>
        )}
        <p className="muted small">
          A common size blends in with everyone else's. Once it's shielded, everything after — providing liquidity,
          withdrawing, sending home to Zcash — stays private.
        </p>
        {depositFeeBps > 0 && (
          <p className="muted small">
            A {bpsText(depositFeeBps)} deposit fee comes out of what you shield, as a second public transfer from
            your wallet.
          </p>
        )}
        <button className="btn block" onClick={() => void shield()} disabled={busy || typed.trim() === ""}>
          {busy && acting === "shield" ? <Spinner /> : null}
          {typed.trim() === "" ? "Enter an amount" : `Shield ${typed.trim()} ${token.label}`}
        </button>
        {feedback("shield")}
      </div>

      {acting && !showsCard[acting] && feedback(acting)}

      {unspent.length > 0 && (
        <div className="card">
          <h3>Send</h3>
          <p className="muted small">
            What you send is <strong>public</strong> — the tokens visibly leave the vault when the batch
            settles. What stays hidden is which notes paid for it, and what you have left.
          </p>
          <div className="field-row">
            <input
              className="input"
              inputMode="decimal"
              placeholder={`0.0 ${token.label}`}
              value={payTyped}
              onChange={(event) => {
                setPayTyped(event.target.value);
                setPairing(null);
              }}
              disabled={busy}
            />
            <button className="btn" onClick={() => void send("withdraw")} disabled={busy || payTyped.trim() === ""}>
              To a stealth wallet
            </button>
          </div>
          {COMMON_SIZES[token.label] && (
            <div className="earn-quick">
              {COMMON_SIZES[token.label].map((size) => (
                <button
                  key={size}
                  className={payTyped.trim() === size ? "earn-share-option selected" : "earn-share-option"}
                  disabled={busy}
                  onClick={() => {
                    setPayTyped(size);
                    setPairing(null);
                  }}
                >
                  {size} {token.label}
                </button>
              ))}
            </div>
          )}
          <p className="muted small">
            Plus {amountOf(asset.mint, fee)} to the relayer, which carries it so you never sign a Solana
            transaction{withdrawFeeBps > 0 ? `, and a ${bpsText(withdrawFeeBps)} withdrawal fee on what reaches a stealth wallet` : ""}.
            {bridgeOff
              ? nearExit
                ? ` Home to Zcash, it is withdrawn to a one-time Solana wallet first, which then sends it through NEAR Intents and pays that transaction from the SOL it is given${isZec ? "" : `; 1Click swaps the ${token.label} to ZEC`}. NEAR takes its own fee. Your Zcash address is recorded publicly on NEAR — use a fresh one.`
                : " A common size leaves the pool like many others."
              : " Home to Zcash at a common size, your exit looks like the relayer's own cover traffic, which goes out at exactly these sizes."}
          </p>
          {nearExit && demo && (
            <p className="muted small">
              <StandInChip /> In this demo the stand-in pays your exit in test ZEC from its own float. With no testnet
              wallet of your own, it goes to the demo's Zcash wallet, already filled in.
            </p>
          )}
          {(!bridgeOff || nearExit) && (
            <div className="field-row">
              <input
                className="input"
                placeholder="u1… (your Zcash address)"
                value={exitTo}
                onChange={(event) => setExitTo(event.target.value)}
                disabled={busy}
              />
              <button
                className="btn secondary"
                onClick={() => void send(nearExit ? "near-exit" : "exit")}
                disabled={busy || payTyped.trim() === "" || exitTo.trim() === ""}
              >
                Home to Zcash
              </button>
            </div>
          )}
          {!isZec && !bridgeOff && (
            <p className="muted small">
              Sent to Zcash as ZEC, priced at the oracle when it's paid, less the exit fee. The federation swaps the{" "}
              {token.label} afterwards, in its own name — you never sign on Solana. The amount leaving the pool is public,
              so send a different amount than you shielded.
            </p>
          )}
          {pairing && (
            <Notice
              tone="warn"
              title="This would link back to your wallet"
              action={
                <button className="btn secondary small" onClick={() => void send(pairing.kind, true)} disabled={busy}>
                  Send anyway
                </button>
              }
            >
              Your wallet shielded {amountOf(asset.mint, pairing.shield.amount)}{" "}
              {ago((Date.now() - pairing.shield.at) / 1000)}, in public. Sending about the same amount this soon lets
              anyone pair the two on an explorer. Wait a few hours, or send a different size.
            </Notice>
          )}
          {feedback("send")}
        </div>
      )}

      {vaults.length > 0 && (
        <div className="card pools-pointer">
          <div>
            <h3>Provide liquidity</h3>
            <p className="muted small">
              Put your shielded balance into {vaults.length === 1 ? "a pool" : `${vaults.length} pools`} on Orca without
              the market seeing it's you.
            </p>
          </div>
          <Link to="/pools" className="btn secondary small">
            <Icon name="pool" size={14} />
            Pools
          </Link>
        </div>
      )}

      {notes !== null && unspentAll.every((note) => BigInt(note.amount) === 0n) && (
        <EmptyState icon="lock" title="Nothing shielded yet">
          Shield some tokens above, and they become notes only your signature can open.
        </EmptyState>
      )}

      {showsCard.stealth && (
        <div className="card">
          <h3>Withdrawn, sitting in the open</h3>
          <p className="muted small">
            Each of these is an address only your signature can reach, holding what one of your spends paid
            out. The tokens in them are <strong>public</strong> — that is what withdrawing means. Putting one
            back in the pool makes it a note again, at whatever it holds.
          </p>
          {stealth.length > 0 && (
            <table className="table">
              <tbody>
                {stealth.map((entry) => (
                  <tr key={entry.index}>
                    <td>{amountOf(asset.mint, entry.held)}</td>
                    <td className="muted">{entry.destination.slice(0, 8)}…</td>
                    <td>
                      {reshielding === entry.index ? (
                        <span className="small">
                          <Spinner /> {status ?? "Working…"}
                        </span>
                      ) : (
                        <>
                          <button
                            className="btn secondary small"
                            onClick={() => void reshield(entry)}
                            disabled={busy || reshielding !== null}
                          >
                            Re-shield
                          </button>
                          {nearExit && entry.held > 0n && (
                            <button
                              className="btn secondary small"
                              onClick={() => void stealthToZcash(entry)}
                              disabled={busy || reshielding !== null || exitTo.trim() === ""}
                            >
                              To Zcash
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {nearExit && stealth.length > 0 && (
            <div className="field-row">
              <input
                className="input"
                placeholder="u1… (your Zcash address, for To Zcash)"
                value={exitTo}
                onChange={(event) => setExitTo(event.target.value)}
                disabled={busy || reshielding !== null}
                aria-label="Zcash address to send a stealth wallet's ZEC to"
              />
            </div>
          )}
          {feedback("stealth")}
        </div>
      )}

      {unspent.length > 0 && (
        <div className="card">
          <h3>Your notes</h3>
          <table className="table">
            <thead>
              <tr>
                <th>Amount</th>
                <th>Position in the pool</th>
              </tr>
            </thead>
            <tbody>
              {unspent.map((note) => (
                <tr key={note.leafIndex}>
                  <td>{amountOf(asset.mint, BigInt(note.amount))}</td>
                  <td className="muted">#{note.leafIndex}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {(notes ?? []).some((note) => note.spent) && (
            <p className="muted small">
              {(notes ?? []).filter((note) => note.spent).length} already spent, kept out of the total.
            </p>
          )}
        </div>
      )}
    </>
  );
}

/// Basis points as a percentage: 25 → "0.25%".
function bpsText(bps: number): string {
  return `${bps / 100}%`;
}
