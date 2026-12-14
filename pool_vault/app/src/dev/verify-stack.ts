import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PoolAsset, assetDepositInstructions, depositSplit } from "../pool/asset_deposit";
import { poolWorker } from "../pool/prover";
import { encodeAssetDepositMemo } from "@repo/federation/memo";
import type { JoinSplitProvingArtifacts } from "@repo/scripts/join_split";
import { IndexerClient } from "../api/indexer";
import { keysFromHex, obliviousTransport } from "../api/oblivious";
import { RelayerClient, RelayerInfo } from "../api/relayer";
import { Session } from "../pool/session";
import { NO_ZCASH_TEST_ADDRESS, localKeypairSigner } from "../playground";
import { SpendableAssetNotes, exitFromPool, withdrawFromPool } from "../pool/asset_spend";
import { MINTS, readPoolAssets } from "../api/chain";
import { exitStealthViaNear, inboundWallets, nextInboundIndex, shieldInbound } from "../pool/near_in";
import { exitStatus, inboundStatus, requestInboundQuote } from "../pool/near_quote";
import { stealthHoldings } from "../pool/stealth_in";

const RELAYER_URL = process.env.RELAYER_URL ?? "http://127.0.0.1:18802";
const INDEXER_URL = process.env.INDEXER_URL ?? "http://127.0.0.1:18801";
const USER_KEY = process.env.USER_KEY ?? path.resolve(process.cwd(), "..", ".playground", "keys", "user.json");

/// The dev server's playground bridge — the same endpoints the page uses to drive the local chain.
const BRIDGE = process.env.BRIDGE_URL ?? "http://localhost:5173";
const REPO = path.resolve(process.cwd(), "..");

function obliviousFromStack(): ReturnType<typeof obliviousTransport> | null {
  const override = process.env.OHTTP_RELAY_URL;
  if (override === "") return null;
  const stackFile = path.join(REPO, ".playground", "stack.json");
  if (!existsSync(stackFile)) return null;
  const stack = JSON.parse(readFileSync(stackFile, "utf8")) as { ohttpRelayUrl?: string; ohttpKeysHex?: string };
  const relayUrl = override ?? stack.ohttpRelayUrl;
  if (!relayUrl || !stack.ohttpKeysHex) return null;
  return obliviousTransport({ relayUrl, keys: async () => keysFromHex(stack.ohttpKeysHex!) });
}


const zec = (zat: string | bigint) => `${(Number(zat) / 1e8).toFixed(8)} ZEC`;
const DEPOSIT_ZAT = 3_000_000n;

async function bridge<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BRIDGE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer?.error ?? `HTTP ${response.status} from ${path}`);
  return answer as T;
}

/// The circuit off disk: in a browser the app fetches it from /circuits.
const artifacts: JoinSplitProvingArtifacts = {
  wasm: readFileSync(path.join(REPO, "circuits", "joinsplit_typed_js", "joinsplit_typed.wasm")),
  zkey: readFileSync(path.join(REPO, "circuits", "joinsplit_typed_final.zkey")),
};

async function main(): Promise<void> {
  const transport = obliviousFromStack();
  const relayerUrl = transport?.relayerUrl ?? RELAYER_URL;
  const indexerUrl = transport?.indexerUrl ?? INDEXER_URL;
  const relayer = new RelayerClient(relayerUrl, transport?.fetch);
  const indexer = new IndexerClient(indexerUrl, transport?.fetch);
  console.log(
    transport
      ? `network: every relayer and indexer request encrypted to the operator's gateway, posted to ${transport.relayUrl}`
      : "network: direct — the relayer and the indexer see the address this runs from"
  );

  const info = await relayer.info();
  console.log(`relayer ${relayerUrl}: program ${info.programId}`);
  const programId = new PublicKey(info.programId);
  console.log(`  proof of work: ${info.pow && info.pow.difficultyBits > 0 ? `${info.pow.difficultyBits} bits` : "off"}`);
  if (!info.federation) {
    console.log("  no fresh federation status — the app would refuse to quote a deposit");
  } else {
    const { entry, exit, zcashDepositAddress, minConfirmations } = info.federation;
    console.log(`  deposit address ${zcashDepositAddress}`);
    console.log(`  entry ${entry.feeBps} bps, exit ${exit.feeBps} bps, funded at ${minConfirmations} confirmations`);
  }
  for (const fee of info.fees) console.log(`  relayer fee on asset ${fee.assetId}: ${fee.minFeeBaseUnits} base units`);

  const assets = await indexer.assets();
  console.log(`indexer ${indexerUrl}: ${assets.map((asset) => `asset ${asset.assetId} has ${asset.total}`).join(", ") || "no assets"}`);

  const secretKey = await playgroundUserKey();
  const session = await Session.open(localKeypairSigner(secretKey));
  console.log(`wallet ${session.signer.publicKey.toBase58()}: signed once, keys derived`);

  for (const asset of assets) {
    const { notes, leaves } = await session.notesInAsset(asset.assetId, indexer, programId);
    const unspent = notes.filter((note) => !note.spent && BigInt(note.amount) > 0n);
    console.log(`  asset ${asset.assetId}: ${unspent.length} unspent note(s) of ${leaves.length} are this wallet's`);
  }

  if (process.argv.includes("--near")) return nearDeposit(info, relayer, indexer, session, programId);
  if (!process.argv.includes("--full")) {
    console.log("\n(pass --full to run a deposit, a withdrawal and an exit through the app's own code,");
    console.log(" or --near for a deposit through the playground's fake 1Click)");
    return;
  }

  const status = info.federation;
  if (!status) throw new Error("no federation status: nothing can be deposited");
  const stack = await bridge<{ userAccount: string; relayer: string; complianceRawPubHex: string; zcashNetwork?: string }>(
    "/__playground/stack"
  );
  if (stack.zcashNetwork === "testnet") {
    throw new Error("--full sends from the playground's regtest Zcash wallet; on testnet, send the deposit from your wallet app");
  }
  const zecAsset = Number(process.env.ZEC_ASSET_ID ?? 40);
  const fee = publishedFee(info, zecAsset);
  const spendOptions = {
    compliancePublicKey: Uint8Array.from(Buffer.from(stack.complianceRawPubHex, "hex")),
    relayerKey: new PublicKey(info.relayer),
    fee,
    artifacts,
    onWaiting: () => console.log("  proved; with the relayer, waiting for its submission window"),
  };

  const deposit = async (label: string): Promise<SpendableAssetNotes & { amount: bigint }> => {
    const before = new Set((await session.notesInAsset(zecAsset, indexer, programId)).notes.map((note) => note.leafIndex));
    const address = await session.noteAddress();
    const { address: refundAddress } = await bridge<{ address: string }>("/__playground/new-address", { accountUuid: stack.userAccount });
    const memo = encodeAssetDepositMemo({
      assetId: zecAsset,
      notePubkey: Buffer.from(address.notePubkey, "hex"),
      viewPubkey: Buffer.from(address.viewPubkey, "hex"),
      refundAddress,
    });
    console.log(`\n${label}: sending ${zec(DEPOSIT_ZAT)} into asset ${zecAsset}`);
    await bridge("/__playground/send", {
      fromAddress: (await bridge<{ userAddress: string }>("/__playground/stack")).userAddress,
      toAddress: status.zcashDepositAddress,
      amountZat: DEPOSIT_ZAT.toString(),
      memoHex: Buffer.from(memo).toString("hex"),
    });
    const { height } = await bridge<{ height: number }>("/__playground/mine", { blocks: status.minConfirmations });
    console.log(`  mined to height ${height}; waiting for the federation to make the note`);
    return waitForNewNote(session, indexer, zecAsset, programId, before);
  };

  const first = await deposit("deposit");
  console.log(`  a ${zec(first.amount)} note is in the pool at position ${first.spend[0]}`);
  console.log("withdraw: proving (a second or two)…");
  const connection = new Connection(process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899", "confirmed");
  const zecPoolAsset = (await readPoolAssets(connection, programId)).find((entry) => entry.assetId === zecAsset);
  const withdrawn = await withdrawFromPool(relayer, first, {
    ...spendOptions,
    owed: first.amount,
    withdrawFeeBps: zecPoolAsset?.withdrawFeeBps ?? 0,
  });
  console.log(`  ${zec(withdrawn.amount)} goes to stealth wallet ${withdrawn.destination.toBase58()}`);

  const second = await deposit("exit: funding a second note first");
  const { address: payoutAddress } = await bridge<{ address: string }>("/__playground/new-address", { accountUuid: stack.userAccount });
  console.log("  proving the exit…");
  await exitFromPool(relayer, second, { ...spendOptions, owed: second.amount, zcashAddress: payoutAddress });
  console.log(`  exit requested to ${payoutAddress.slice(0, 18)}… — the federation pays it on its next run`);
  await bridge("/__playground/mine", { blocks: 1 });
  await bridge("/__playground/mine", { blocks: 1 });
  console.log("  mined twice; the payout should be in the Zcash wallet (./scripts/playground.sh zcash)");
}

async function shieldFromWallet(
  session: Session,
  connection: Connection,
  programId: PublicKey,
  indexer: IndexerClient,
  asset: PoolAsset,
  amount: bigint
): Promise<{ leafIndex: number; amount: bigint }> {
  const before = await session.notesInAsset(asset.assetId, indexer, programId);
  const seen = new Set(before.notes.map((note) => note.leafIndex));
  const { value } = depositSplit(asset, amount);
  const proof = await poolWorker.joinSplitProve({
    assetId: asset.assetId,
    leaves: before.leaves,
    notes: before.notesHex,
    spend: [],
    owed: "0",
    depositing: value.toString(),
    signer: session.signer.publicKey.toBase58(),
    fee: "0",
    artifacts,
  });
  const held = await getAccount(connection, getAssociatedTokenAddressSync(asset.mint, session.signer.publicKey)).then(
    (account) => account.amount,
    () => 0n // no wrapped-SOL account yet: the deposit wraps it
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const transaction = new Transaction({ feePayer: session.signer.publicKey, blockhash, lastValidBlockHeight }).add(
    ...assetDepositInstructions({ programId, depositor: session.signer.publicKey, asset, amount, proof, held })
  );
  const signed = await session.signer.signTransaction!(transaction);
  const signature = await connection.sendRawTransaction((signed as Transaction).serialize());
  await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  for (let attempt = 0; attempt < 30; attempt++) {
    const { notes } = await session.notesInAsset(asset.assetId, indexer, programId);
    const found = notes.find((note) => !seen.has(note.leafIndex) && note.type === 0 && BigInt(note.amount) > 0n);
    if (found) return { leafIndex: found.leafIndex, amount: BigInt(found.amount) };
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`the shielded ${asset.assetId} note never appeared`);
}

const NO_ZCASH_REFUND_ADDRESS = NO_ZCASH_TEST_ADDRESS;

async function nearDeposit(info: RelayerInfo, relayer: RelayerClient, indexer: IndexerClient, session: Session, programId: PublicKey) {
  const near = info.near;
  if (!near) throw new Error("the relayer runs no NEAR route (PLAYGROUND_NEAR=off?)");
  const stack = await bridge<{
    userAccount: string | null;
    userAddress: string | null;
    oneClickManagerPubkey?: string;
    zcashNetwork?: string;
    zcashBridge?: boolean;
    complianceRawPubHex: string;
  }>("/__playground/stack");
  const standIn = stack.zcashNetwork === "testnet" && stack.zcashBridge === false;
  if (standIn && !stack.userAddress) throw new Error("the stand-in has no user Zallet to pay from (is ./scripts/zcash_testnet.sh up?)");
  const patience = standIn ? 10 : 1;
  if (!stack.oneClickManagerPubkey) throw new Error("stack.json names no fake 1Click key");
  const connection = new Connection(process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899", "confirmed");
  const asset = (await readPoolAssets(connection, programId)).find((entry) => entry.mint.equals(MINTS.zec));
  if (!asset) throw new Error("the program has no ZEC pool asset");
  const size = BigInt(near.sizesZat[0]);
  const refundTo =
    stack.zcashNetwork === "off"
      ? NO_ZCASH_REFUND_ADDRESS
      : standIn
        ? stack.userAddress!
        : (await bridge<{ address: string }>("/__playground/new-address", { accountUuid: stack.userAccount })).address;
  const before = new Set((await session.notesInAsset(asset.assetId, indexer, programId)).notes.map((note) => note.leafIndex));

  const quoteFor = async () =>
    requestInboundQuote({
      session,
      relayer,
      near,
      index: nextInboundIndex(await inboundWallets(session, connection, asset.mint)),
      sizeZat: size,
      refundTo,
      managerPubkey: stack.oneClickManagerPubkey,
    });
  const waitFor = async (depositAddress: string, done: (status: ReturnType<typeof inboundStatus>) => boolean) => {
    for (let attempt = 0; attempt < 60 * patience; attempt++) {
      const status = inboundStatus((await relayer.nearStatus(depositAddress)).status);
      if (done(status)) return status;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error(`${depositAddress} never got there`);
  };

  const quote = await quoteFor();
  console.log(`\nnear: send ${zec(quote.amountInZat)} to ${quote.depositAddress} for a ${zec(size)} note (inbound wallet #${quote.index})`);
  await bridge("/__playground/near-pay", { depositAddress: quote.depositAddress });
  const arrived = await waitFor(quote.depositAddress, (status) => status.done);
  console.log(`  1Click: ${arrived.text}`);
  if (arrived.failed) throw new Error("the fake 1Click didn't pay out");
  const wallet = (await inboundWallets(session, connection, asset.mint)).find((entry) => entry.index === quote.index);
  if (!wallet || wallet.held === 0n) throw new Error(`inbound wallet #${quote.index} holds nothing`);
  console.log(`  inbound wallet ${wallet.destination} holds ${zec(wallet.held)}`);
  const { leaves, notesHex } = await session.notesInAsset(asset.assetId, indexer, programId);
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
    artifacts,
    onStatus: (status) => console.log(`  ${status}`),
  });
  console.log(`  shielded: ${signature}`);
  let shielded: number | null = null;
  for (let attempt = 0; attempt < 20 && shielded === null; attempt++) {
    const { notes } = await session.notesInAsset(asset.assetId, indexer, programId);
    const found = notes.find((note) => !before.has(note.leafIndex) && note.type === 0 && BigInt(note.amount) > 0n);
    if (found) {
      if (BigInt(found.amount) !== size) throw new Error(`the note is ${zec(found.amount)}, not ${zec(size)}`);
      console.log(`  a ${zec(found.amount)} note is in the pool at position ${found.leafIndex}`);
      shielded = found.leafIndex;
      break;
    }
    if (attempt === 19) throw new Error("the shielded note never appeared");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const left = (await inboundWallets(session, connection, asset.mint)).find((entry) => entry.index === quote.index)!;
  console.log(`  inbound wallet left with ${zec(left.held)}; the relayer took ${zec(near.shieldFeeZat)}`);

  if (!near.exits) throw new Error("the relayer doesn't quote exits through NEAR");
  const tree = await session.notesInAsset(asset.assetId, indexer, programId);
  console.log(`\nnear exit: withdrawing the ${zec(size)} note to a stealth wallet (proving, then the relayer's window)`);
  const withdrawn = await withdrawFromPool(
    relayer,
    { assetId: asset.assetId, leaves: tree.leaves, notes: tree.notesHex, spend: [shielded!] },
    {
      compliancePublicKey: Uint8Array.from(Buffer.from(stack.complianceRawPubHex, "hex")),
      relayerKey: new PublicKey(info.relayer),
      fee: publishedFee(info, asset.assetId),
      owed: size,
      withdrawFeeBps: asset.withdrawFeeBps ?? 0,
      artifacts,
    }
  );
  let stealth = null as Awaited<ReturnType<typeof stealthHoldings>>[number] | null;
  for (let attempt = 0; attempt < 60 && !stealth; attempt++) {
    [stealth] = await stealthHoldings(session, connection, asset, [shielded!]);
    if (!stealth) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  if (!stealth || stealth.destination !== withdrawn.destination.toBase58()) throw new Error("the withdrawal never settled into its stealth wallet");
  console.log(`  stealth wallet ${stealth.destination} holds ${zec(stealth.held)} and ${stealth.lamports} lamports`);
  const out = await exitStealthViaNear({
    session,
    connection,
    relayer,
    mint: asset.mint,
    decimals: 8,
    wallet: stealth,
    zcashAddress: standIn ? stack.userAddress! : NO_ZCASH_REFUND_ADDRESS,
    managerPubkey: stack.oneClickManagerPubkey,
    onStatus: (status) => console.log(`  ${status}`),
  });
  console.log(`  sent ${zec(out.quote.amountIn)} to ${out.quote.depositAddress}, the wallet paying: ${out.signature}`);
  let outStatus = exitStatus("PENDING_DEPOSIT");
  for (let attempt = 0; attempt < 30 * patience && !outStatus.done; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    outStatus = exitStatus((await relayer.nearStatus(out.quote.depositAddress)).status);
  }
  console.log(`  1Click: ${outStatus.text} (about ${zec(out.quote.amountOutZat)} on Zcash)`);
  if (outStatus.status !== "SUCCESS") throw new Error("the exit didn't complete");
  const [after] = await stealthHoldings(session, connection, asset, [shielded!]);
  console.log(`  stealth wallet left with ${zec(after?.held ?? 0n)}`);

  const swapContext = { session, connection, programId, indexer, relayer, info, stack };
  if (standIn) {
    console.log("\nnear exits, USDC and SOL: skipped — the stand-in's float pays them in real testnet ZEC");
  } else {
    await nearSwapExit(swapContext, MINTS.usdc, "USDC", 6, 10_000_000n);
    await nearSwapExit(swapContext, NATIVE_MINT, "SOL", 9, 100_000_000n);
  }

  const short = await quoteFor();
  const shortZat = standIn ? 1_000_000n : short.amountInZat / 2n;
  console.log(`\nnear, short: sending ${zec(shortZat)} of ${zec(short.amountInZat)} to ${short.depositAddress}`);
  await bridge("/__playground/near-pay", { depositAddress: short.depositAddress, amountZat: shortZat.toString() });
  const refunded = await waitFor(short.depositAddress, (status) => status.status === "REFUNDED");
  console.log(`  1Click: ${refunded.text}`);
}

async function nearSwapExit(
  context: { session: Session; connection: Connection; programId: PublicKey; indexer: IndexerClient; relayer: RelayerClient; info: RelayerInfo; stack: { complianceRawPubHex: string; oneClickManagerPubkey?: string } },
  mint: PublicKey,
  symbol: string,
  decimals: number,
  amount: bigint
) {
  const { session, connection, programId, indexer, relayer, info, stack } = context;
  const units = (value: bigint) => Number(value) / 10 ** decimals;
  const asset = (await readPoolAssets(connection, programId)).find((entry) => entry.mint.equals(mint));
  if (!asset) throw new Error(`the program has no ${symbol} pool asset`);
  const note = await shieldFromWallet(session, connection, programId, indexer, asset, amount);
  console.log(`\nnear exit, ${symbol}: shielded ${units(note.amount)} ${symbol} from the playground wallet; withdrawing it`);
  const tree = await session.notesInAsset(asset.assetId, indexer, programId);
  const out = await withdrawFromPool(
    relayer,
    { assetId: asset.assetId, leaves: tree.leaves, notes: tree.notesHex, spend: [note.leafIndex] },
    {
      compliancePublicKey: Uint8Array.from(Buffer.from(stack.complianceRawPubHex, "hex")),
      relayerKey: new PublicKey(info.relayer),
      fee: publishedFee(info, asset.assetId),
      owed: note.amount,
      withdrawFeeBps: asset.withdrawFeeBps ?? 0,
      artifacts,
    }
  );
  let stealth = null as Awaited<ReturnType<typeof stealthHoldings>>[number] | null;
  for (let attempt = 0; attempt < 60 && !stealth; attempt++) {
    [stealth] = await stealthHoldings(session, connection, asset, [note.leafIndex]);
    if (!stealth) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  if (!stealth || stealth.destination !== out.destination.toBase58()) throw new Error(`the ${symbol} withdrawal never settled`);
  console.log(`  stealth wallet holds ${units(stealth.held)} ${symbol} and ${stealth.lamports} lamports`);
  const swapped = await exitStealthViaNear({
    session,
    connection,
    relayer,
    mint,
    decimals,
    wallet: stealth,
    zcashAddress: NO_ZCASH_REFUND_ADDRESS,
    managerPubkey: stack.oneClickManagerPubkey,
    onStatus: (status) => console.log(`  ${status}`),
  });
  let status = exitStatus("PENDING_DEPOSIT");
  for (let attempt = 0; attempt < 30 && !status.done; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    status = exitStatus((await relayer.nearStatus(swapped.quote.depositAddress)).status);
  }
  console.log(`  1Click: ${status.text} (about ${zec(swapped.quote.amountOutZat)} on Zcash for ${units(swapped.quote.amountIn)} ${symbol})`);
  if (status.status !== "SUCCESS") throw new Error(`the ${symbol} exit didn't complete`);
  const [after] = await stealthHoldings(session, connection, asset, [note.leafIndex]);
  const lamports = await connection.getBalance(new PublicKey(stealth.destination), "confirmed");
  console.log(`  stealth wallet left with ${units(after?.held ?? 0n)} ${symbol} and ${lamports} lamports`);
}

function publishedFee(info: RelayerInfo, assetId: number): bigint {
  const entry = info.fees.find((fee) => fee.assetId === assetId);
  if (!entry) throw new Error(`the relayer publishes no fee for asset ${assetId}`);
  return BigInt(entry.minFeeBaseUnits);
}

/// The playground user's key: from the dev server if it is running, otherwise from the file it keeps.
async function playgroundUserKey(): Promise<Uint8Array> {
  try {
    const response = await fetch(`${BRIDGE}/__playground/user-key`);
    if (response.ok) return Uint8Array.from((await response.json()) as number[]);
  } catch {
    // The dev server isn't running; fall back to the file.
  }
  return Uint8Array.from(JSON.parse(readFileSync(USER_KEY, "utf8")));
}

async function waitForNewNote(
  session: Session,
  indexer: IndexerClient,
  assetId: number,
  programId: PublicKey,
  before: Set<number>
): Promise<SpendableAssetNotes & { amount: bigint }> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { notes, leaves, notesHex } = await session.notesInAsset(assetId, indexer, programId);
    const found = notes.find((note) => !before.has(note.leafIndex) && !note.spent && note.type === 0 && BigInt(note.amount) > 0n);
    if (found) return { assetId, leaves, notes: notesHex, spend: [found.leafIndex], amount: BigInt(found.amount) };
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await bridge("/__playground/mine", { blocks: 1 });
  }
  throw new Error(`the deposit's note never appeared in asset ${assetId}`);
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
