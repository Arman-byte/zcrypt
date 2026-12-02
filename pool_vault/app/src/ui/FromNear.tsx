import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Connection, PublicKey } from "@solana/web3.js";
import type { NearRouteInfo, RelayerClient } from "../api/relayer";
import { NO_ZCASH_TEST_ADDRESS, type PlaygroundApi } from "../playground";
import { type DemoApi, demoOneClickManagerPubkey } from "../demo";
import type { PoolAsset } from "../pool/asset_deposit";
import type { Session } from "../pool/session";
import { InboundWallet, inboundWallets, nextInboundIndex, shieldInbound } from "../pool/near_in";
import {
  InboundQuote,
  inboundStatus,
  refundAddressProblem,
  rememberInboundQuote,
  rememberedInboundQuote,
  requestInboundQuote,
} from "../pool/near_quote";
import { shieldSizeFor } from "../pool/near_shield";
import { paymentRequestUri, zecDecimal } from "../pool/zip321";
import { Icon, Notice, Spinner } from "./components";
import { Copy } from "./Copy";
import { plural } from "./format";
import { StandInChip } from "./DemoWallet";
import { TxSignatures } from "./Signatures";
import { demoMode } from "../config";

function zcashTestnetExplorer(address: string): string | null {
  if (!demoMode || !address.startsWith("tm")) return null;
  return `https://testnet.zcashexplorer.app/address/${address}`;
}

const STATUS_POLL_MS = 15_000;
const ARRIVAL_POLL_MS = 30_000;

export function FromNear({
  session,
  connection,
  relayer,
  programId,
  asset,
  near,
  leaves,
  notesHex,
  ready,
  onShielded,
  playground = null,
  demo = null,
}: {
  session: Session;
  connection: Connection;
  relayer: RelayerClient;
  programId: PublicKey;
  asset: PoolAsset;
  near: NearRouteInfo;
  leaves: string[];
  notesHex: string[];
  /// Whether the pool's leaves are loaded: a shield proves against them.
  ready: boolean;
  onShielded: () => Promise<void>;
  playground?: PlaygroundApi | null;
  demo?: DemoApi | null;
}) {
  const sizes = near.sizesZat.map(BigInt);
  const [size, setSize] = useState<bigint>(sizes[0] ?? 0n);
  const [refundTo, setRefundTo] = useState("");
  // An open deposit survives leaving this page, and a reload, for the tab.
  const owner = session.signer.publicKey.toBase58();
  const [open, setOpen] = useState(() => ({ owner, quote: rememberedInboundQuote(owner) }));
  const quote = open.owner === owner ? open.quote : null;
  const setQuote = useCallback((next: InboundQuote | null) => setOpen({ owner, quote: next }), [owner]);
  useEffect(() => {
    if (open.owner === owner) rememberInboundQuote(owner, open.quote);
    else setOpen({ owner, quote: rememberedInboundQuote(owner) });
  }, [open, owner]);
  const [quoting, setQuoting] = useState(false);
  const [swap, setSwap] = useState<ReturnType<typeof inboundStatus> | null>(null);
  /// Inbound wallets holding enough to shield — this quote's, or one left over from an earlier visit.
  const [arrived, setArrived] = useState<InboundWallet[]>([]);
  const [shielding, setShielding] = useState<number | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState<{ text: string; signature: string } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [demoProblem, setDemoProblem] = useState<string | null>(null);
  useEffect(() => {
    setDemoProblem(null);
    if (!demo || !quote) return;
    void demo.info().then(
      (info) => {
        if (info.canSendZat !== null && info.canSendZat < quote.amountInZat) setDemoProblem(
            "The demo's Zcash wallet is out of test ZEC right now, so it can't send this one for you. If it just sent one for you, " +
              "that deposit is still on its way: in a few minutes it shows up on this card as arrived, ready to shield. " +
              "Otherwise try again later, or send it from a testnet Zcash wallet of your own."
          );
        else if (info.sendsLeft === 0) setDemoProblem("You've had today's test ZEC sends from the demo. Send it from a testnet Zcash wallet of your own, or come back tomorrow.");
        else if (info.budgetLeftZat < quote.amountInZat) setDemoProblem("The demo has sent all the test ZEC it can today. Try again tomorrow.");
      },
      () => undefined
    );
  }, [demo, quote]);
  /// Wallets a shield was already started for, so a poll doesn't start it twice.
  const attempted = useRef(new Set<number>());

  const shieldFee = BigInt(near.shieldFeeZat);
  const uri = quote ? paymentRequestUri({ address: quote.depositAddress, amountZat: quote.amountInZat }) : null;

  const findArrivals = useCallback(async () => {
    const wallets = await inboundWallets(session, connection, asset.mint);
    setArrived(wallets.filter((wallet) => shieldSizeFor(wallet.held, near) !== null));
  }, [session, connection, asset.mint, near]);

  useEffect(() => {
    void findArrivals().catch(() => undefined);
    if (!quote) return;
    const timer = setInterval(() => void findArrivals().catch(() => undefined), ARRIVAL_POLL_MS);
    return () => clearInterval(timer);
  }, [findArrivals, quote]);

  useEffect(() => {
    if (!quote) return;
    let current = true;
    const poll = async () => {
      try {
        const next = inboundStatus((await relayer.nearStatus(quote.depositAddress)).status);
        if (!current) return;
        setSwap(next);
        if (next.done && !next.failed) await findArrivals();
      } catch {
        // A missed poll is retried on the next tick; the arrival scan doesn't depend on the relayer at all.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), STATUS_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [quote, relayer, findArrivals]);

  useEffect(() => {
    if (!uri) return setQr(null);
    let current = true;
    // Black on white whatever the theme: some scanners can't read it inverted.
    QRCode.toDataURL(uri, { errorCorrectionLevel: "M", margin: 2, width: 438, color: { dark: "#000000", light: "#ffffff" } })
      .then((url) => current && setQr(url))
      .catch(() => current && setQr(null));
    return () => {
      current = false;
    };
  }, [uri]);

  const shield = useCallback(
    async (wallet: InboundWallet) => {
      attempted.current.add(wallet.index);
      setShielding(wallet.index);
      setError(null);
      try {
        const signature = await shieldInbound({
          session,
          connection,
          relayer,
          programId,
          asset,
          near,
          leaves,
          notesHex,
          wallet,
          onStatus: setStatus,
        });
        const note = shieldSizeFor(wallet.held, near)!;
        setFinished({
          text: `${zecDecimal(note)} ZEC went into the pool as a new note only your signature can open. The relayer paid the Solana fee and took ${zecDecimal(shieldFee)} ZEC for it.`,
          signature,
        });
        if (quote?.index === wallet.index) {
          setQuote(null);
          setSwap(null);
        }
        setArrived((list) => list.filter((entry) => entry.index !== wallet.index));
        await onShielded();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setStatus(null);
        setShielding(null);
      }
    },
    [session, connection, relayer, programId, asset, near, leaves, notesHex, quote, shieldFee, onShielded]
  );

  // Without Zcash there's no address of yours to give: fill in a test one.
  useEffect(() => {
    if (playground?.zcashNetwork === "off") setRefundTo((current) => current || NO_ZCASH_TEST_ADDRESS);
  }, [playground]);

  // Shield what arrives, one at a time, once the pool's leaves are loaded.
  useEffect(() => {
    if (!ready || shielding !== null) return;
    const next = arrived.find((wallet) => !attempted.current.has(wallet.index));
    if (next) void shield(next);
  }, [ready, shielding, arrived, shield]);

  async function getAddress() {
    // The playground's wallets are on regtest or testnet; its 1Click doesn't mind.
    const problem = refundAddressProblem(refundTo, playground || demo ? ["u1", "utest1", "uregtest1"] : undefined);
    if (problem) return setError(problem);
    setQuoting(true);
    setError(null);
    setFinished(null);
    try {
      const wallets = await inboundWallets(session, connection, asset.mint);
      const next = await requestInboundQuote({
        session,
        relayer,
        near,
        index: nextInboundIndex(wallets),
        sizeZat: size,
        refundTo,
        managerPubkey: playground?.oneClickManagerPubkey ?? demoOneClickManagerPubkey,
      });
      setQuote(next);
      setSwap(inboundStatus("PENDING_DEPOSIT"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuoting(false);
    }
  }

  async function payFromPlayground(short: boolean) {
    if (!playground || !quote) return;
    setPaying(true);
    setError(null);
    try {
      await playground.nearPay(quote.depositAddress, short ? quote.amountInZat / 2n : undefined);
      setSwap(inboundStatus((await relayer.nearStatus(quote.depositAddress)).status));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPaying(false);
    }
  }

  async function payFromDemo(short: boolean) {
    if (!demo || !quote) return;
    setPaying(true);
    setDemoProblem(null);
    try {
      await demo.sendTestZec(quote.depositAddress, short);
      setQuote({ ...quote, sentByDemo: true });
      setSwap(inboundStatus((await relayer.nearStatus(quote.depositAddress)).status));
    } catch (err) {
      setDemoProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setPaying(false);
    }
  }

  const minutes = quote?.timeEstimate ? Math.ceil(quote.timeEstimate / 60) : null;

  return (
    <div className="card">
      <h3>
        From Zcash, through NEAR Intents <StandInChip />
      </h3>
      <p className="small">
        Send ZEC from any Zcash wallet to a 1Click deposit address. NEAR Intents pays it out on Solana to a fresh
        wallet only you can sign for, and this page shields it as one note of exactly the size you pick.
      </p>
      {demo && (
        <p className="small">
          No Zcash wallet needed: pick a size, use the demo's Zcash wallet as the refund address, and once the address
          shows, "Send test ZEC for me" pays it from the demo's wallet. The stand-in sees it after 3 confirmations
          (a few minutes on testnet) and pays out on Solana.
        </p>
      )}

      {!quote && (
        <>
          <div className="field-label small">Note size</div>
          <div className="earn-quick">
            {sizes.map((option) => (
              <button
                key={option.toString()}
                className={option === size ? "earn-share-option selected" : "earn-share-option"}
                disabled={quoting}
                onClick={() => setSize(option)}
              >
                {zecDecimal(option)} ZEC
              </button>
            ))}
          </div>
          <div className="field-label small">Refund address</div>
          <div className="field-row">
            <input
              className="input mono"
              placeholder="u1… — a fresh unified address of yours"
              value={refundTo}
              onChange={(event) => setRefundTo(event.target.value)}
              disabled={quoting}
              aria-label="Zcash refund address"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          {demo?.zcashAddress && (
            <div className="actions">
              <button className="btn secondary small" disabled={quoting} onClick={() => setRefundTo(demo.zcashAddress!)}>
                Use the demo's Zcash wallet
              </button>
            </div>
          )}
          {playground?.drivesZcash && (
            <div className="actions">
              <button
                className="btn secondary small"
                disabled={quoting}
                onClick={() => void playground.newAddress().then(setRefundTo, (err) => setError(String(err)))}
              >
                Use a fresh playground address
              </button>
            </div>
          )}
          <p className="hint small">
            Where 1Click returns your ZEC if it can't complete the swap. It's recorded publicly on NEAR, so use a
            fresh address from your wallet rather than one you've given out.
          </p>
          <div className="actions">
            <button className="btn" disabled={quoting || size === 0n} onClick={() => void getAddress()}>
              {quoting ? <Spinner /> : null}
              {quoting ? "Asking 1Click and checking its signature…" : "Get a deposit address"}
            </button>
          </div>
        </>
      )}

      {quote && (
        <>
          <div className="field-label small">Send exactly</div>
          <div className="mono">
            {zecDecimal(quote.amountInZat)} ZEC <Copy text={zecDecimal(quote.amountInZat)} />
          </div>
          <p className="muted small">
            That's your {zecDecimal(quote.sizeZat)} ZEC note, the {zecDecimal(shieldFee)} ZEC shield fee, and NEAR's
            fee of {zecDecimal(quote.amountInZat - quote.sizeZat - shieldFee)} ZEC.
          </p>
          <div className="field-label small">To</div>
          <div className="mono small break">
            {quote.depositAddress} <Copy text={quote.depositAddress} />
            {zcashTestnetExplorer(quote.depositAddress) && (
              <>
                {" · "}
                <a href={zcashTestnetExplorer(quote.depositAddress)!} target="_blank" rel="noreferrer noopener">
                  View on Zcash testnet explorer
                </a>
              </>
            )}
          </div>
          <p className="hint small">
            Signed by 1Click and checked on this device: it pays your new Solana wallet, not the relayer. Less than this is
            refunded, less NEAR's fee. The address is transparent, so the amount and time of this send are public on Zcash — which
            is why the note is a common size.
          </p>
          {uri && (
            <div className="actions">
              {demo && swap?.status === "PENDING_DEPOSIT" && !quote.sentByDemo && (
                <button className="btn" disabled={paying || demoProblem !== null} onClick={() => void payFromDemo(false)}>
                  {paying ? <Spinner /> : null}
                  {paying ? "Sending test ZEC…" : "Send test ZEC for me"}
                </button>
              )}
              {!demo && playground && swap?.status === "PENDING_DEPOSIT" && (
                <button className="btn" disabled={paying} onClick={() => void payFromPlayground(false)}>
                  {paying ? <Spinner /> : null}
                  Send it (playground)
                </button>
              )}
              <a className="btn secondary" href={uri}>
                Open in wallet
                <Icon name="external" />
              </a>
              {demo && swap?.status === "PENDING_DEPOSIT" && !quote.sentByDemo && (
                <button className="btn ghost" disabled={paying || demoProblem !== null} onClick={() => void payFromDemo(true)}>
                  Send too little
                </button>
              )}
              {!demo && playground && swap?.status === "PENDING_DEPOSIT" && (
                <button className="btn ghost" disabled={paying} onClick={() => void payFromPlayground(true)}>
                  Send too little
                </button>
              )}
              <button
                className="btn ghost"
                disabled={shielding !== null}
                onClick={() => {
                  setQuote(null);
                  setSwap(null);
                }}
              >
                Start over
              </button>
            </div>
          )}
          {qr && (
            <figure className="qr">
              <img src={qr} alt="QR code of this payment: the deposit address and amount" />
              <figcaption className="small muted">
                Scan with your phone's Zcash wallet. It fills in the address and the amount; you check them and send.
              </figcaption>
            </figure>
          )}
          {demo && demoProblem && swap?.status === "PENDING_DEPOSIT" && <Notice tone="bad">{demoProblem}</Notice>}
        </>
      )}

      {finished ? (
        <Notice tone="good" title="Shielded">
          {finished.text}
          <TxSignatures signatures={[finished.signature]} />
        </Notice>
      ) : status ? (
        <Notice tone="pending" title="Shielding">
          {status}
        </Notice>
      ) : (
        quote &&
        swap &&
        !(demo && swap.status === "PENDING_DEPOSIT" && (demoProblem || !(paying || quote.sentByDemo))) && (
          <Notice tone={swap.failed ? "bad" : "pending"} title={swap.failed ? "Not completed" : swap.done ? "Arrived" : "In progress"}>
            {swap.status === "PENDING_DEPOSIT" && demo
              ? paying
                ? "Sending the test ZEC from the demo's Zcash wallet."
                : "Sent from the demo's Zcash wallet. Waiting for 1Click to see it on Zcash."
              : swap.text}
            {!swap.done && minutes ? ` Usually about ${plural(minutes, "minute")} in all. This page checks every 15 seconds.` : ""}
          </Notice>
        )
      )}

      {arrived.length > 0 && shielding === null && (
        <div className="small">
          {arrived.map((wallet) => (
            <div key={wallet.index} className="field-row">
              <span>
                {zecDecimal(wallet.held)} ZEC arrived and is waiting to be shielded.
              </span>
              <button className="btn small" disabled={!ready} onClick={() => void shield(wallet)}>
                Shield it
              </button>
            </div>
          ))}
        </div>
      )}

      {error && <Notice tone="bad">{error}</Notice>}
    </div>
  );
}
