// The way in through NEAR Intents, the app's half (scripts/one_click.ts, federation/near_route.ts).

import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import type { JoinSplitProvingArtifacts } from "@repo/scripts/join_split";
import { JOIN_SPLIT_CIRCUIT } from "../config";
import type { NearRouteInfo, RelayerClient } from "../api/relayer";
import { BlockhashExpiredError, PoolAsset, confirmByPolling, depositSplit } from "./asset_deposit";
import { nearShieldTransaction, shieldSizeFor } from "./near_shield";
import { exitLamportsNeeded, nearExitTransaction } from "./near_exit";
import { ExitQuote, requestExitQuote } from "./near_quote";
import { readCounter } from "./near_quote";
import { poolWorker } from "./prover";
import type { Session } from "./session";

/// How many unused inbound wallets past the last used one are checked for a payment.
const INBOUND_GAP = 5;

export interface InboundWallet {
  index: number;
  destination: string;
  /// Whether its ZEC account exists — NEAR created it, so it has been paid.
  used: boolean;
  /// ZEC it holds, in zatoshi.
  held: bigint;
}

/// The inbound wallets from 0 to the last used one plus a gap, with what each holds.
export async function inboundWallets(session: Session, connection: Connection, mint: PublicKey): Promise<InboundWallet[]> {
  const found: InboundWallet[] = [];
  let checkedTo = Math.max(readCounter(), 0) + INBOUND_GAP;
  for (let from = 0; from < checkedTo; ) {
    const indices = Array.from({ length: checkedTo - from }, (_, i) => from + i);
    const wallets = await session.stealthWallets(indices, "inbound");
    const accounts = wallets.map((wallet) => getAssociatedTokenAddressSync(mint, new PublicKey(wallet.destination), true));
    const infos = await connection.getMultipleAccountsInfo(accounts, "confirmed");
    wallets.forEach((wallet, i) => {
      const info = infos[i];
      const held = info ? unpackAccount(accounts[i], info).amount : 0n;
      found.push({ index: wallet.index, destination: wallet.destination, used: info !== null, held });
    });
    from = checkedTo;
    const lastUsed = found.reduce((last, wallet) => (wallet.used ? wallet.index : last), -1);
    checkedTo = Math.max(checkedTo, lastUsed + 1 + INBOUND_GAP);
  }
  return found;
}

export function nextInboundIndex(wallets: InboundWallet[]): number {
  const lastUsed = wallets.reduce((last, wallet) => (wallet.used ? wallet.index : last), -1);
  return Math.max(lastUsed + 1, readCounter());
}

export async function shieldInbound(options: {
  session: Session;
  connection: Connection;
  relayer: RelayerClient;
  programId: PublicKey;
  asset: PoolAsset;
  near: NearRouteInfo;
  leaves: string[];
  notesHex: string[];
  wallet: InboundWallet;
  onStatus?: (status: string) => void;
  /// The circuit itself, where there's nowhere to fetch it from (the Node stack check).
  artifacts?: JoinSplitProvingArtifacts;
}): Promise<string> {
  const { session, connection, relayer, programId, asset, near, leaves, notesHex, wallet, onStatus } = options;
  const size = shieldSizeFor(wallet.held, near);
  if (size === null) throw new Error(`inbound wallet #${wallet.index} holds less than the smallest note plus the shield fee`);

  onStatus?.("Proving the new note.");
  const proof = await poolWorker.joinSplitProve({
    assetId: asset.assetId,
    leaves,
    notes: notesHex,
    spend: [],
    owed: "0",
    depositing: depositSplit(asset, size).value.toString(),
    signer: wallet.destination,
    fee: "0",
    artifacts: options.artifacts,
    circuit: JOIN_SPLIT_CIRCUIT,
  });

  if (!near.lookupTable) throw new Error("the relayer hasn't published its lookup table for shields yet");
  const table = (await connection.getAddressLookupTable(new PublicKey(near.lookupTable))).value;
  if (!table) throw new Error("the relayer's lookup table for shields isn't on chain");
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const transaction = nearShieldTransaction({
    programId,
    asset,
    wallet: new PublicKey(wallet.destination),
    size,
    proof,
    near,
    table,
    blockhash,
  });
  onStatus?.("Signing as the inbound wallet.");
  const { signature, destination } = await session.signStealth(wallet.index, transaction.message.serialize(), "inbound");
  if (destination !== wallet.destination) throw new Error("the worker signed for a different wallet");
  transaction.addSignature(new PublicKey(wallet.destination), signature);

  onStatus?.("The relayer is paying for and sending the shield.");
  const sent = await relayer.nearShield(Buffer.from(transaction.serialize()).toString("base64"), lastValidBlockHeight);
  return sent.signature;
}

export async function exitStealthViaNear(options: {
  session: Session;
  connection: Connection;
  relayer: RelayerClient;
  mint: PublicKey;
  decimals: number;
  /// The stealth wallet: its index (the spent note's position), what it holds of `mint`, and its SOL.
  wallet: { index: number; destination: string; held: bigint; lamports: bigint };
  zcashAddress: string;
  managerPubkey?: string;
  onStatus?: (status: string) => void;
}): Promise<{ signature: string; quote: ExitQuote }> {
  const { session, connection, relayer, mint, decimals, wallet, zcashAddress, managerPubkey, onStatus } = options;
  if (wallet.held <= 0n) throw new Error(`stealth wallet ${wallet.destination.slice(0, 8)}… holds nothing to send`);
  if (wallet.lamports < exitLamportsNeeded(mint)) {
    throw new Error(`stealth wallet ${wallet.destination.slice(0, 8)}… hasn't the SOL to pay for its exit`);
  }

  onStatus?.("Asking 1Click for a quote and checking its signature.");
  const quote = await requestExitQuote({
    relayer,
    mint: mint.toBase58(),
    amount: wallet.held,
    recipient: zcashAddress,
    refundTo: wallet.destination,
    managerPubkey,
  });

  for (let attempt = 1; ; attempt++) {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const transaction = nearExitTransaction({
      mint,
      decimals,
      wallet: new PublicKey(wallet.destination),
      depositAddress: new PublicKey(quote.depositAddress),
      amount: wallet.held,
      blockhash,
      lastValidBlockHeight,
    });
    onStatus?.("Signing as the stealth wallet.");
    const { signature, destination } = await session.signStealth(wallet.index, transaction.compileMessage().serialize());
    if (destination !== wallet.destination) throw new Error("the worker signed for a different wallet");
    transaction.addSignature(new PublicKey(wallet.destination), Buffer.from(signature));

    onStatus?.(attempt === 1 ? "Sending it to 1Click." : "It didn't land in time; sending it again.");
    const sent = await connection.sendRawTransaction(transaction.serialize());
    try {
      await confirmByPolling(connection, sent, lastValidBlockHeight);
      return { signature: sent, quote };
    } catch (err) {
      if (!(err instanceof BlockhashExpiredError) || attempt >= EXIT_SEND_ATTEMPTS) throw err;
    }
  }
}

/// How many times an exit is sent before the page gives up and says so.
const EXIT_SEND_ATTEMPTS = 3;
