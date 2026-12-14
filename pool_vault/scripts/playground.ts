// A Zcash user's side of the bridge, one command per step (./scripts/playground.sh help).

import * as anchor from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { createCloseAccountInstruction, getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { existsSync, readFileSync, statSync, writeFileSync } from "fs";
import { encodeAssetDepositMemo } from "../federation/memo";
import { JoinSplitPayload, OpAction, STEALTH_TOPUP_LAMPORTS } from "../federation/op_payload";
import { OwnAssetNotes, OwnedLeaf, shieldInstruction } from "../federation/own_notes";
import { FederationPublicStatus } from "../federation/public_status";
import { ZalletRpcError } from "../federation/zallet";
import { MARKETS, MINTS } from "./markets/addresses";
import { closeMeteoraPosition, loadMeteoraMarket, meteoraSwap, meteoraUnclaimedFees, openMeteoraPosition } from "./markets/meteora";
import { closeOrcaPosition, collectOrcaFees, loadOrcaMarket, openOrcaPosition, orcaSwap } from "./markets/orca";
import { sendAsWallet, sendBuilderAsWallet } from "./markets/send";
import { noteSeedFromKeypair } from "./note_derivation";
import {
  MIN_CONFIRMATIONS,
  SOLANA_RPC_URL,
  Stack,
  httpAssetLeafSource,
  loadKeypair,
  playgroundPath,
  readJson,
  readOnlyProgram,
  saveKeypair,
  writeJson,
} from "./playground_common";
import { RegtestZcash } from "./regtest_zcash";
import { NoteViewingKey, deriveNoteAddress, joinSplitOpRecordPda, poolAssetVaultPda, splPoolAssetPda } from "./join_split";
import { amountBeforeFee, poolWithdrawalFee } from "./pool_fees";
import { buildJoinSplitRequest } from "./join_split_request";
import { liquidityVaultPda } from "./vault_op";
import { ALL_PLAYGROUND_VAULTS, ASSETS, PLAYGROUND_VAULTS, loadIdl } from "./playground_common";
import { DecodedTx, PublicMove, amountKind, crowdOf, decodeTx, historyOf, summarize, tokenAmount } from "./privacy_audit";
import { COMMON_SIZES, commonSizeUnits } from "./common_sizes";
import { ASSET_DECIMALS } from "../federation/prices";
import { deriveMetaAddress, deriveOwnStealthPayment, tryRecoverStealthScalar } from "./stealth";
import { StealthWallet } from "./stealth_wallet";
import { findStuckWithdrawals, selfSettleWithdrawal } from "./self_settle";

/// SOL a stealth wallet keeps when it swaps its spare SOL back to ZEC.
const STEALTH_SOL_RESERVE = 30_000_000n;
/// A DLMM position's rent, a token account and fees, kept back as plain SOL.
const DLMM_SOL_RESERVE = 100_000_000n;

type Asset = (typeof ASSETS)[keyof typeof ASSETS];

/// What the CLI remembers between commands.
interface UserState {
  version: 2;
  deposits: { asset: string; amountZat: string; txid: string; refundAddress: string }[];
  stealthWallets: {
    destination: string;
    ephemeralPubkeyHex: string;
    /// The note it was paid from, e.g. "ZEC-52".
    fromNote: string;
    position?: { kind: "orca" | "meteora"; address: string };
  }[];
  /// `operation`: the exit's join-split record.
  exits: { note: string; address: string; operation: string }[];
}

class UserError extends Error {}
const fail = (message: string): never => {
  throw new UserError(message);
};

const zec = (zat: bigint | number | string) => `${(Number(zat) / 1e8).toFixed(8)} ZEC`;
const sol = (lamports: bigint | number) => `${(Number(lamports) / 1e9).toFixed(6)} SOL`;
const usdc = (units: bigint | number) => `${(Number(units) / 1e6).toFixed(4)} USDC`;
const bps = (value: number) => `${(value / 100).toFixed(2)}%`;
/// An asset's base units, in its own denomination.
const units = (asset: Asset, amount: bigint) =>
  asset === ASSETS.zec ? zec(amount) : asset === ASSETS.sol ? sol(amount) : usdc(amount);
const assetNamed = (name: string | undefined): Asset =>
  Object.values(ASSETS).find((asset) => asset.label.toLowerCase() === (name ?? "zec").toLowerCase()) ??
  fail(`Unknown asset "${name}": zec, sol or usdc`);
/// "ZEC-52": the asset and the note's leaf in that asset's tree.
const noteRef = (asset: Asset, leafIndex: number) => `${asset.label}-${leafIndex}`;
const short = (text: string, keep = 12) => (text.length > keep * 2 + 1 ? `${text.slice(0, keep)}…${text.slice(-6)}` : text);
const heading = (text: string) => console.log(`\n${text}`);
const line = (text = "") => console.log(`  ${text}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function next(commands: string[]) {
  heading("Next");
  for (const command of commands) line(command);
}

type RegtestStack = Stack & { userAccount: string; userAddress: string };

class Playground {
  readonly stack: RegtestStack;
  readonly connection = new Connection(SOLANA_RPC_URL, "confirmed");
  readonly zcash = new RegtestZcash();
  readonly user: UserState;
  readonly identity: Keypair;
  readonly seed: Buffer;
  readonly meta: ReturnType<typeof deriveMetaAddress>;
  readonly programId: PublicKey;
  readonly relayer: PublicKey;
  readonly viewing: Promise<NoteViewingKey>;
  readonly notes: OwnAssetNotes;
  private programClient?: ReturnType<typeof readOnlyProgram>;

  constructor(readOnly = false) {
    const stack = readJson<Stack>("stack.json") ?? fail("The playground isn't running. Start it with ./scripts/playground.sh up");
    if (!readOnly && ((stack.zcashNetwork ?? "regtest") !== "regtest" || !stack.userAccount || !stack.userAddress)) {
      fail(
        "The playground is on Zcash testnet, where there is no playground Zcash wallet to drive. You're the user: pay " +
          "from your own wallet app and use the web app (cd app && npm run dev). Follow the federation with ./scripts/playground.sh logs"
      );
    }
    this.stack = stack as RegtestStack;
    const saved = readJson<UserState>("user.json");
    this.user = saved?.version === 2 ? saved : { version: 2, deposits: [], stealthWallets: [], exits: [] };
    // Your key: the one secret the app keeps.
    this.identity = loadKeypair("user") ?? Keypair.generate();
    saveKeypair("user", this.identity);
    this.seed = noteSeedFromKeypair(this.identity);
    this.meta = deriveMetaAddress(this.seed);
    this.programId = new PublicKey(this.stack.programId);
    this.relayer = new PublicKey(this.stack.relayer);
    this.viewing = deriveNoteAddress(this.seed);
    this.notes = new OwnAssetNotes({
      programId: this.programId,
      leaves: httpAssetLeafSource(this.stack.indexerUrl),
      viewing: this.viewing,
    });
  }

  get program() {
    this.programClient ??= readOnlyProgram(this.connection);
    return this.programClient;
  }

  save() {
    writeJson("user.json", this.user);
  }

  async federationStatus(): Promise<FederationPublicStatus> {
    const info: any = await this.relayerRequest("GET", "/v1/info");
    return info.federation ?? fail("The federation hasn't published its status — is it running? ./scripts/playground.sh logs");
  }

  /// The fee the relayer publishes for an asset.
  async withdrawFeeBps(asset: Asset): Promise<number> {
    const account: any = await (this.program.account as any).splPoolAsset.fetch(splPoolAssetPda(this.program.programId, asset.assetId));
    return account.withdrawFeeBps as number;
  }

  async publishedFee(asset: Asset): Promise<bigint> {
    const info: any = await this.relayerRequest("GET", "/v1/info");
    const entry = (info?.fees ?? []).find((fee: any) => fee.assetId === asset.assetId);
    if (!entry) fail(`The relayer publishes no fee for ${asset.label} — it doesn't serve that asset.`);
    return BigInt(entry.minFeeBaseUnits);
  }

  async relayerRequest(method: "GET" | "POST", route: string, body?: unknown): Promise<any> {
    let response: Response;
    try {
      response = await fetch(`${this.stack.relayerUrl}${route}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      return fail("The relayer isn't answering — is the playground running? ./scripts/playground.sh up");
    }
    const result: any = await response.json();
    if (!response.ok) fail(`The relayer refused: ${result.error ?? response.status}`);
    return result;
  }

  async tokenBalance(owner: PublicKey, mint: PublicKey): Promise<bigint> {
    try {
      return (await getAccount(this.connection, getAssociatedTokenAddressSync(mint, owner, true))).amount;
    } catch {
      return 0n;
    }
  }

  async unspentNotes(asset: Asset): Promise<{ owned: OwnedLeaf[]; synced: Awaited<ReturnType<OwnAssetNotes["sync"]>> }> {
    const synced = await this.notes.sync(asset.assetId);
    return { owned: this.notes.unspent(synced), synced };
  }

  /// The note `ref` names ("ZEC-52"), if it is yours and unspent.
  async unspentNote(ref: string | undefined, usage: string) {
    const match = /^([a-z]+)-(\d+)$/i.exec(ref ?? "") ?? fail(`usage: ./scripts/playground.sh ${usage}`);
    const asset = assetNamed(match[1]);
    const leafIndex = Number(match[2]);
    const { owned, synced } = await this.unspentNotes(asset);
    const note =
      owned.find((leaf) => leaf.leafIndex === leafIndex) ??
      fail(`${noteRef(asset, leafIndex)} isn't one of your unspent notes. See ./scripts/playground.sh notes`);
    return { asset, note, tree: synced.tree, ref: noteRef(asset, leafIndex) };
  }

  stealthWallet(arg: string | undefined) {
    const number = Number(arg);
    const entry = this.user.stealthWallets[number - 1] ?? fail(`No stealth wallet #${arg}. See ./scripts/playground.sh wallets`);
    const destination = new PublicKey(entry.destination);
    const scalar = tryRecoverStealthScalar(this.meta, Buffer.from(entry.ephemeralPubkeyHex, "hex"), destination);
    if (scalar === null) fail("That wallet can't be derived from your key.");
    return { number, entry, wallet: new StealthWallet(destination, scalar!) };
  }

  async submitJoinSplit(
    spend: { asset: Asset; note: OwnedLeaf; tree: Awaited<ReturnType<OwnAssetNotes["sync"]>>["tree"] },
    intent: JoinSplitPayload,
    owed: bigint,
    fee: bigint,
    payoutAmount?: bigint
  ) {
    const request = await buildJoinSplitRequest(
      { assetId: spend.asset.assetId, inputs: [{ note: spend.note.note, leafIndex: spend.note.leafIndex }], tree: spend.tree },
      {
        viewing: await this.viewing,
        intent,
        compliancePublicKey: Buffer.from(this.stack.complianceRawPubHex, "hex"),
        relayer: this.relayer,
        fee,
        owed,
        payoutAmount,
      }
    );
    // Constant-rate submission: the relayer answers when the asset's next window runs, not when we ask.
    const info: any = await this.relayerRequest("GET", "/v1/info");
    const windowMs: number | undefined = info?.submission?.windowMs;
    if (windowMs) {
      line(
        `The relayer holds it for ${spend.asset.label}'s next window (up to ${Math.round(windowMs / 1000)}s), ` +
          `then sends ${info.submission.opsPerWindow} operation(s) at once — yours among its own cover.`
      );
      line("That wait is the privacy: a steady rate says nothing about when you acted.");
    }
    const { signature } = await this.relayerRequest("POST", "/v1/join-split", request);
    return { signature: signature as string, operation: joinSplitOpRecordPda(this.programId, request.nullifiers[0]) };
  }

  async waitForSettlement(operation: PublicKey, payee?: PublicKey, timeoutMs = 15 * 60_000): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const record = await this.program.account.joinSplitOpRecord.fetchNullable(operation);
      if (record === null) {
        const [newest] = await this.connection.getSignaturesForAddress(payee ?? operation, { limit: 1 }, "confirmed");
        return newest?.signature ?? null;
      }
      await sleep(2_000);
    }
    return null;
  }

  /// Who's who among accounts a Solana transaction touches.
  labels(): Map<string, string> {
    const labels = new Map<string, string>([
      [this.identity.publicKey.toBase58(), "YOUR KEY (this would link the transaction to you)"],
      [this.stack.operator, "the federation"],
      [this.stack.relayer, "the relayer"],
      [this.stack.trader, "another trader"],
      [this.stack.programId, "the pool program"],
      [MARKETS.orca.zecUsdc.toBase58(), "Orca's ZEC/USDC pool"],
      [MARKETS.orca.zecSol.toBase58(), "Orca's ZEC/SOL pool"],
      [MARKETS.meteora.zecSol.toBase58(), "Meteora's ZEC/SOL pool"],
      [MINTS.zec.toBase58(), "the ZEC token"],
      [MINTS.usdc.toBase58(), "the USDC token"],
    ]);
    this.user.stealthWallets.forEach((wallet, i) => labels.set(wallet.destination, `your stealth wallet #${i + 1}`));
    for (const asset of Object.values(ASSETS)) {
      const name = `the shielded pool (${asset.label})`;
      labels.set(poolAssetVaultPda(this.programId, asset.assetId).toBase58(), name);
      // Token movements are keyed by owner, and the pool's vault is owned by the asset's PDA.
      labels.set(splPoolAssetPda(this.programId, asset.assetId).toBase58(), name);
    }
    for (const { vaultId, pair } of ALL_PLAYGROUND_VAULTS) labels.set(liquidityVaultPda(this.programId, vaultId).toBase58(), `the ${pair} private pool`);
    return labels;
  }

  async showSolanaPublic(signature: string) {
    const tx = await this.connection.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    if (!tx) return line("(transaction not found yet)");
    const keys = [
      ...tx.transaction.message.staticAccountKeys.map((key) => key.toBase58()),
      ...(tx.meta?.loadedAddresses?.writable ?? []).map((key) => key.toBase58()),
      ...(tx.meta?.loadedAddresses?.readonly ?? []).map((key) => key.toBase58()),
    ];
    const labels = this.labels();
    heading("What anyone can see on Solana");
    line(`transaction ${short(signature, 16)}, paid and signed by ${labels.get(keys[0]) ?? short(keys[0])}`);
    const decoded = await decodeTx(this.connection, this.program as any, signature);
    if (decoded) {
      line(`what it did: ${summarize(decoded)}`);
      const moves = decoded.moves.map((m) => `${labels.get(m.owner) ?? short(m.owner)} ${tokenAmount(m.mint, m.delta)}`);
      line(moves.length > 0 ? `tokens that visibly moved: ${moves.join(", ")}` : "tokens that visibly moved: none");
    }
    const named = [...new Set(keys.map((key) => labels.get(key)).filter((label): label is string => label !== undefined))];
    line(`it involves: ${named.join(", ")}`);
    line(`plus ${keys.length - named.length} other accounts (programs, vaults, token accounts, price ticks)`);
    if (!keys.includes(this.identity.publicKey.toBase58())) line("your own key isn't in it");
  }

  async showZcashPublic(txid: string) {
    let tx: any;
    try {
      tx = await this.zcash.node.call("getrawtransaction", [txid, 1]);
    } catch {
      return line("(the node doesn't have this transaction yet)");
    }
    const actions = (tx.orchard?.actions?.length ?? 0) + (tx.ironwood?.actions?.length ?? 0);
    const saplingParts = (tx.vShieldedSpend?.length ?? 0) + (tx.vShieldedOutput?.length ?? 0);
    const transparent = (tx.vin?.length ?? 0) + (tx.vout?.length ?? 0);
    const fee = [tx.orchard?.valueBalanceZat, tx.ironwood?.valueBalanceZat, tx.valueBalanceZat].reduce((sum, v) => sum + BigInt(v ?? 0), 0n);
    heading("What anyone can see on Zcash");
    line(`a shielded transaction: ${actions + saplingParts} encrypted parts, fee ${zec(fee)}`);
    line(
      transparent === 0
        ? "no sender, no recipient, no amount, no memo: every part is encrypted"
        : `${transparent} transparent input(s)/output(s) are public`
    );
    line(`raw fields: ./scripts/playground.sh observe ${short(txid, 10)}… (full txid ${txid})`);
  }
}

async function unwrapSol(connection: Connection, wallet: StealthWallet) {
  const account = getAssociatedTokenAddressSync(MINTS.wsol, wallet.publicKey);
  if (!(await connection.getAccountInfo(account))) return;
  await sendAsWallet(connection, wallet, new Transaction().add(createCloseAccountInstruction(account, wallet.publicKey, wallet.publicKey)));
}

async function walletBalances(pg: Playground, owner: PublicKey): Promise<string> {
  const [lamports, zecUnits, usdcUnits] = await Promise.all([
    pg.connection.getBalance(owner),
    pg.tokenBalance(owner, MINTS.zec),
    pg.tokenBalance(owner, MINTS.usdc),
  ]);
  return `${zec(zecUnits)}, ${usdc(usdcUnits)}, ${sol(lamports)}`;
}

/// Amounts typed in a command, e.g. "0.05", in base units.
function parseUnits(typed: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(typed)) fail(`"${typed}" isn't an amount`);
  const [whole, fraction = ""] = typed.split(".");
  if (fraction.length > decimals) fail(`"${typed}" has more decimals than the token (${decimals})`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}
const DECIMALS: Record<string, number> = { ZEC: 8, SOL: 9, USDC: 6 };

/// `--amount X` from a command's arguments, in the asset's base units.
function amountFlag(args: string[], asset: Asset): bigint | undefined {
  const at = args.indexOf("--amount");
  if (at < 0) return undefined;
  return parseUnits(args[at + 1] ?? fail("--amount needs a value"), DECIMALS[asset.label]);
}
const positional = (args: string[]) => args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--amount");

async function price(pg: Playground) {
  const status = await pg.federationStatus();
  heading("What the federation publishes (your app reads it from the relayer's /v1/info)");
  line(`deposit address: ${short(status.zcashDepositAddress, 20)}`);
  line(`entry fee ${bps(status.entry.feeBps)}, exit fee ${bps(status.exit.feeBps)}; deposits are funded at ${status.minConfirmations} confirmations`);
  line("into the ZEC pool, ask for the note you want and the fee goes on top: \"deposit 0.1\" sends 0.1 plus the fee");
  line(`common sizes, which hide among everyone else's: ${COMMON_SIZES.ZEC.join(", ")} ZEC`);
  line("into SOL or USDC, the amount is what you send, converted at the oracle");
  for (const asset of Object.values(ASSETS)) {
    line(`relayer fee on a ${asset.label} spend: ${units(asset, await pg.publishedFee(asset))}`);
  }
  line(`stock: ${zec(status.stock.solanaZat)} on Solana (exact: it's public on-chain),`);
  line(`       at least ${zec(status.stock.zcashAtLeastZat)} on Zcash (rounded down to whole 10 ZEC steps, so payouts don't show in it)`);
  next(["./scripts/playground.sh deposit 0.1          (ZEC into the ZEC pool; add sol or usdc to land in those)"]);
}

async function deposit(pg: Playground, args: string[]) {
  const [amountArg = "0.1", assetArg] = positional(args);
  const typedZat = parseUnits(amountArg, 8);
  if (typedZat <= 0n) fail("usage: ./scripts/playground.sh deposit <ZEC> [zec|sol|usdc] [--print]");
  const asset = assetNamed(assetArg);
  const status = await pg.federationStatus();
  const amountZat = asset === ASSETS.zec ? amountBeforeFee(typedZat, status.entry.feeBps) : typedZat;
  const zecSizes = commonSizeUnits("ZEC", ASSET_DECIMALS.ZEC);
  const viewing = await pg.viewing;
  const refundAddress = await pg.zcash.newAddress(pg.zcash.userWallet, pg.stack.userAccount);
  const memo = encodeAssetDepositMemo({
    assetId: asset.assetId,
    notePubkey: Buffer.from(viewing.address.notePubkey.toString(16).padStart(64, "0"), "hex"),
    viewPubkey: viewing.address.viewPubkey,
    refundAddress,
  });
  const memoHex = Buffer.from(memo).toString("hex");
  const into = asset === ASSETS.zec ? "a ZEC note" : `a ${asset.label} note, bought at the oracle price`;

  let txid = "";
  if (args.includes("--print")) {
    // The command is long, so it goes in a file rather than the terminal.
    const file = playgroundPath(`deposit-${pg.user.deposits.length + 1}.sh`);
    const params = JSON.stringify([pg.stack.userAddress, [{ address: status.zcashDepositAddress, amount: Number(amountZat) / 1e8, memo: memoHex }], null, null, "FullPrivacy"]);
    writeFileSync(file, `#!/usr/bin/env bash\n# Sends your deposit from your Zcash wallet.\n./scripts/zcash_regtest.sh user-wallet z_sendmany '${params}'\n`);
    heading("Your app would ask your Zcash wallet to send this");
    line(`amount: ${zec(amountZat)}`);
    line(`to:     ${short(status.zcashDepositAddress, 20)}`);
    line(`memo:   zpool2:${asset.assetId}:<your note address>:<a fresh refund address of yours>`);
    heading("Send it yourself");
    line(`cat ${file}      (to read the exact command)`);
    line(`bash ${file}`);
  } else {
    txid = await pg.zcash.send(pg.zcash.userWallet, pg.stack.userAddress, [{ address: status.zcashDepositAddress, amountZat, memoHex }]);
    heading("What happened");
    line(`Your Zcash wallet sent ${zec(amountZat)} to the federation.`);
    if (asset === ASSETS.zec) {
      line(`That is a ${zec(typedZat)} note plus the ${bps(status.entry.feeBps)} entry fee on top, so the note lands on exactly ${zec(typedZat)}.`);
      if (!zecSizes.includes(typedZat)) {
        line(`⚠ ${zec(typedZat)} isn't a common size (${COMMON_SIZES.ZEC.join(", ")} ZEC): its public entry into the pool will be one of a kind.`);
      }
    }
    line(`The memo names your note address, for ${into}, and a fresh refund address of yours.`);
    line("Only your key can open or spend the note the federation makes for it.");
    await pg.showZcashPublic(txid);
    heading("What the federation learns");
    line("the amount and the memo (a note address and a refund address) — not who sent it");
  }
  pg.user.deposits.push({ asset: asset.label, amountZat: amountZat.toString(), txid, refundAddress });
  pg.save();
  next([`./scripts/playground.sh mine ${MIN_CONFIRMATIONS}     (the federation funds it at ${MIN_CONFIRMATIONS} confirmations)`, "./scripts/playground.sh notes"]);
}

async function mine(pg: Playground, args: string[]) {
  const blocks = Number(args[0] ?? 1);
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > 200) fail("usage: ./scripts/playground.sh mine [1-200]");
  const logFile = playgroundPath("federation.log");
  const offset = existsSync(logFile) ? statSync(logFile).size : 0;
  const height = await pg.zcash.mine(blocks);

  // A federation run that started after the last block has seen them all.
  const deadline = Date.now() + 180_000;
  let caughtUp = false;
  while (Date.now() < deadline) {
    const run = readJson<{ zcashHeight: number }>("run.json");
    if (run && run.zcashHeight >= height) {
      caughtUp = true;
      break;
    }
    await sleep(500);
  }
  heading(`Mined ${blocks} Zcash block(s); the chain is at height ${height}`);
  const lines = existsSync(logFile)
    ? readFileSync(logFile).subarray(offset).toString("utf8").split("\n").filter((entry) => entry.includes("[federation]"))
    : [];
  heading("What the federation did");
  if (lines.length === 0) line(caughtUp ? "nothing new" : "it hasn't run since — see ./scripts/playground.sh logs");
  for (const entry of lines) line(entry.replace(/^\S+ \[federation\] /, ""));
  if (lines.some((entry) => /exit payout .* paid|refunded deposit/.test(entry))) {
    line("(that Zcash payment reaches your wallet once it's mined: ./scripts/playground.sh mine 1)");
  }
  next(["./scripts/playground.sh notes", "./scripts/playground.sh zcash"]);
}

async function notes(pg: Playground) {
  heading("Your notes, found by trial-decrypting each pool's whole list from the indexer");
  let any = false;
  for (const asset of Object.values(ASSETS)) {
    const { owned } = await pg.unspentNotes(asset);
    for (const leaf of owned) {
      any = true;
      line(`${noteRef(asset, leaf.leafIndex)}: ${units(asset, leaf.note.amount)}`);
    }
  }
  if (!any) line("no unspent notes");
  const pending: string[] = [];
  for (const sent of pg.user.deposits) {
    const refunds = await pg.zcash.notesAt(pg.zcash.userWallet, pg.stack.userAccount, sent.refundAddress);
    if (refunds.length > 0) {
      pending.push(`${zec(sent.amountZat)} into ${sent.asset}: refunded (${zec(refunds[0].valueZat)} back in your Zcash wallet)`);
    } else if (!sent.txid) {
      pending.push(`${zec(sent.amountZat)} into ${sent.asset}: printed for you to send`);
    } else {
      const confirmations = await pg.zcash.userWallet.transactionConfirmations(sent.txid);
      if (confirmations < MIN_CONFIRMATIONS) {
        pending.push(`${zec(sent.amountZat)} into ${sent.asset}: ${confirmations} confirmation(s); funded at ${MIN_CONFIRMATIONS}`);
      }
    }
  }
  if (pending.length > 0) {
    heading("Deposits on their way (a funded one shows up above, after the federation's random delay)");
    for (const entry of pending) line(entry);
  }
  next([
    "./scripts/playground.sh withdraw <note> [--amount X]   (to a fresh stealth wallet)",
    "./scripts/playground.sh exit <note> [--amount X]       (back to your Zcash wallet)",
  ]);
}

async function withdraw(pg: Playground, args: string[]) {
  const spend = await pg.unspentNote(positional(args)[0], "withdraw <note, e.g. ZEC-52> [--amount X]");
  const fee = await pg.publishedFee(spend.asset);
  const bps = await pg.withdrawFeeBps(spend.asset);
  const flagged = amountFlag(args, spend.asset);
  const sizes = commonSizeUnits(spend.asset.label, DECIMALS[spend.asset.label]);
  const fits = (arrives: bigint) => amountBeforeFee(arrives, bps) + fee <= spend.note.note.amount;
  const common = [...sizes].sort((a, b) => (a < b ? 1 : -1)).find(fits);
  const arrives = flagged ?? common;
  const net = arrives !== undefined ? amountBeforeFee(arrives, bps) : spend.note.note.amount - fee;
  if (arrives === undefined || !sizes.includes(arrives)) {
    line(
      `⚠ ${arrives === undefined ? `${spend.ref} can't pay any common size, so all of it goes` : `${units(spend.asset, arrives)} isn't a common size`}` +
        ` (${COMMON_SIZES[spend.asset.label].join(", ")} ${spend.asset.label}): the amount your stealth wallet receives is public, and this one is easy to pick out.`
    );
  }
  const withdrawFee = poolWithdrawalFee(net, bps);
  const amount = net - withdrawFee;
  if (amount <= 0n || net + fee > spend.note.note.amount) {
    fail(`${spend.ref} holds ${units(spend.asset, spend.note.note.amount)}: a withdrawal of it can pay at most that less the ${units(spend.asset, fee)} relayer fee and the ${bps / 100}% withdrawal fee.`);
  }
  const stealth = deriveOwnStealthPayment(pg.seed, pg.meta, spend.note.leafIndex);

  heading("Proving you own a note in the pool, without revealing which one or how much...");
  const { signature, operation } = await pg.submitJoinSplit(
    spend,
    { action: OpAction.WithdrawToSolana, recipient: stealth.destination.toBase58() },
    net + fee,
    fee,
    amount
  );
  pg.user.stealthWallets.push({
    destination: stealth.destination.toBase58(),
    ephemeralPubkeyHex: stealth.ephemeralPubkey.toString("hex"),
    fromNote: spend.ref,
  });
  pg.save();
  const number = pg.user.stealthWallets.length;

  heading("What happened");
  line(`The relayer sent the spend of ${spend.ref}. The request to pay stealth wallet #${number} is inside it, encrypted:`);
  line(`${stealth.destination.toBase58()}`);
  if (net + fee < spend.note.note.amount) line(`The rest, ${units(spend.asset, spend.note.note.amount - net - fee)}, came back to you as a new note.`);
  await pg.showSolanaPublic(signature);
  line(`public: ${units(spend.asset, net + fee)} leaves the pool — not which note, not whose, not that it isn't an exit`);

  heading("Waiting for the federation to settle it...");
  const settlement = await pg.waitForSettlement(operation, stealth.destination);
  if (!settlement) {
    line("not settled yet — see ./scripts/playground.sh logs, then ./scripts/playground.sh wallets");
    return;
  }
  line(`The federation paid ${units(spend.asset, amount)} to stealth wallet #${number}` +
    (withdrawFee > 0n ? `, after a ${bps / 100}% withdrawal fee of ${units(spend.asset, withdrawFee)}` : "") + ",");
  line(`with ${sol(STEALTH_TOPUP_LAMPORTS)} so the wallet can pay its own transaction fees. Only your view key shows it's yours.`);
  line(`it holds: ${await walletBalances(pg, stealth.destination)}`);
  await pg.showSolanaPublic(settlement);
  line("public: this wallet was paid by a settlement batch — not which note or deposit it came from");
  next([`./scripts/playground.sh lp open ${number} orca      (or meteora)`, "./scripts/playground.sh wallets"]);
}

/// The escape path: a withdrawal the federation hasn't paid within a day, paid by the program on your say-so.
async function selfSettle(pg: Playground, args: string[]) {
  const provider = new anchor.AnchorProvider(pg.connection, new anchor.Wallet(pg.identity), { commitment: "confirmed" });
  const program = new anchor.Program<any>(loadIdl(), provider) as any;
  const viewing = await pg.viewing;
  const now = Math.floor(Date.now() / 1000);
  heading("Your withdrawals still waiting for the federation (found from your key alone)");
  let any = false;
  for (const asset of Object.values(ASSETS)) {
    const synced = await pg.notes.sync(asset.assetId);
    const spentLeaves = synced.owned.filter((leaf) => synced.spent.has(leaf.nullifier));
    const stuck = await findStuckWithdrawals({
      program,
      viewing,
      compliancePublicKey: Buffer.from(pg.stack.complianceRawPubHex, "hex"),
      assetId: asset.assetId,
      spentLeaves,
    });
    for (const entry of stuck) {
      any = true;
      const wait = entry.settleableAt - now;
      line(
        `${units(asset, entry.opening.amount)} to ${entry.opening.recipient.toBase58()} — ` +
          (wait > 0 ? `yours to settle in ${Math.ceil(wait / 3600)}h if the federation still hasn't` : "yours to settle now")
      );
      if (wait > 0 || !args.includes("--now")) continue;
      const signature = await selfSettleWithdrawal(program, pg.identity, entry);
      line(`settled it yourself: ${signature}`);
      line(`⚠ ${pg.identity.publicKey.toBase58()} paid for that transaction, so it is now publicly tied to the stealth wallet.`);
    }
  }
  if (!any) line("none — the federation has settled everything you withdrew");
  else if (!args.includes("--now")) next(["./scripts/playground.sh self-settle --now   (settles every one that's ready)"]);
}

async function wallets(pg: Playground) {
  heading("Your stealth wallets (each a fresh address only your view key recognizes)");
  if (pg.user.stealthWallets.length === 0) line("none yet — ./scripts/playground.sh withdraw <note>");
  for (const [i, entry] of pg.user.stealthWallets.entries()) {
    const owner = new PublicKey(entry.destination);
    const position = entry.position ? `; open ${entry.position.kind} position ${short(entry.position.address)}` : "";
    line(`#${i + 1} ${short(entry.destination)}: ${await walletBalances(pg, owner)}${position}`);
  }
}

async function lp(pg: Playground, args: string[]) {
  const [action, walletArg, venue] = args;
  const usage = "usage: ./scripts/playground.sh lp open <wallet#> orca|meteora  |  lp fees <wallet#>  |  lp close <wallet#>";
  if (!["open", "fees", "close"].includes(action)) fail(usage);
  const { number, entry, wallet } = pg.stealthWallet(walletArg);

  if (action === "open") {
    if (entry.position) fail(`Wallet #${number} already has an open ${entry.position.kind} position. Close it first.`);
    const zecBalance = await pg.tokenBalance(wallet.publicKey, MINTS.zec);
    if (zecBalance < 100_000n) fail(`Wallet #${number} has too little ZEC for a position.`);
    let signature: string;
    if (venue === "orca") {
      heading("Swapping half its ZEC for USDC and opening a position around the current price on Orca ZEC/USDC...");
      const market = await loadOrcaMarket(pg.connection, wallet, MARKETS.orca.zecUsdc);
      await sendBuilderAsWallet(pg.connection, wallet, await orcaSwap(market, MINTS.zec, zecBalance / 2n));
      const forPosition = ((await pg.tokenBalance(wallet.publicKey, MINTS.zec)) * 6n) / 10n;
      const opened = await openOrcaPosition(market, { inputMint: MINTS.zec, amount: forPosition, spacingsEachSide: 3 });
      signature = await sendBuilderAsWallet(pg.connection, wallet, opened.tx);
      entry.position = { kind: "orca", address: opened.positionAddress.toBase58() };
    } else if (venue === "meteora") {
      heading("Swapping half its ZEC for SOL and opening a DLMM position on Meteora ZEC/SOL...");
      const pool = await loadMeteoraMarket(pg.connection, MARKETS.meteora.zecSol);
      const zecIsX = pool.tokenX.publicKey.equals(MINTS.zec);
      await sendAsWallet(pg.connection, wallet, await meteoraSwap(pool, wallet.publicKey, MINTS.zec, zecBalance / 2n));
      await unwrapSol(pg.connection, wallet);
      const zecAvailable = await pg.tokenBalance(wallet.publicKey, MINTS.zec);
      const lamports = BigInt(await pg.connection.getBalance(wallet.publicKey));
      const solAvailable = lamports > DLMM_SOL_RESERVE ? lamports - DLMM_SOL_RESERVE : 0n;
      const opened = await openMeteoraPosition(pool, wallet.publicKey, {
        maxX: zecIsX ? zecAvailable : solAvailable,
        maxY: zecIsX ? solAvailable : zecAvailable,
        binsEachSide: 5,
      });
      signature = await sendAsWallet(pg.connection, wallet, opened.transaction, [opened.position]);
      entry.position = { kind: "meteora", address: opened.position.publicKey.toBase58() };
    } else {
      return fail(usage);
    }
    pg.save();
    heading("What happened");
    line(`Stealth wallet #${number} now provides liquidity: position ${entry.position.address}`);
    line(`left in the wallet: ${await walletBalances(pg, wallet.publicKey)}`);
    await pg.showSolanaPublic(signature);
    line("a position's pool, range, size and timing are public — its owner is only your stealth wallet");
    next(["./scripts/playground.sh trade       (someone else trades through your range)", `./scripts/playground.sh lp fees ${number}`, `./scripts/playground.sh lp close ${number}`]);
    return;
  }

  const position = entry.position ?? fail(`Wallet #${number} has no open position.`);
  const positionAddress = new PublicKey(position.address);
  if (action === "fees") {
    if (position.kind === "orca") {
      const market = await loadOrcaMarket(pg.connection, wallet, MARKETS.orca.zecUsdc);
      const before = [await pg.tokenBalance(wallet.publicKey, MINTS.zec), await pg.tokenBalance(wallet.publicKey, MINTS.usdc)];
      await sendBuilderAsWallet(pg.connection, wallet, await collectOrcaFees(market, positionAddress));
      const zecFees = (await pg.tokenBalance(wallet.publicKey, MINTS.zec)) - before[0];
      const usdcFees = (await pg.tokenBalance(wallet.publicKey, MINTS.usdc)) - before[1];
      heading("Fees collected into the stealth wallet");
      line(`${zec(zecFees)} and ${usdc(usdcFees)}`);
    } else {
      const pool = await loadMeteoraMarket(pg.connection, MARKETS.meteora.zecSol);
      const fees = await meteoraUnclaimedFees(pool, positionAddress);
      const zecIsX = pool.tokenX.publicKey.equals(MINTS.zec);
      heading("Fees the position has earned (paid out when you close it)");
      line(`${zec(zecIsX ? fees.x : fees.y)} and ${sol(zecIsX ? fees.y : fees.x)}`);
    }
    next([`./scripts/playground.sh lp close ${number}`]);
    return;
  }

  heading(`Closing the ${position.kind} position and swapping back to ZEC...`);
  if (position.kind === "orca") {
    const market = await loadOrcaMarket(pg.connection, wallet, MARKETS.orca.zecUsdc);
    for (const builder of await closeOrcaPosition(market, positionAddress)) await sendBuilderAsWallet(pg.connection, wallet, builder);
    const usdcUnits = await pg.tokenBalance(wallet.publicKey, MINTS.usdc);
    if (usdcUnits > 0n) await sendBuilderAsWallet(pg.connection, wallet, await orcaSwap(market, MINTS.usdc, usdcUnits));
  } else {
    const pool = await loadMeteoraMarket(pg.connection, MARKETS.meteora.zecSol);
    for (const tx of await closeMeteoraPosition(pool, wallet.publicKey, positionAddress)) await sendAsWallet(pg.connection, wallet, tx);
    await unwrapSol(pg.connection, wallet);
    const spare = BigInt(await pg.connection.getBalance(wallet.publicKey)) - STEALTH_SOL_RESERVE;
    if (spare > 0n) {
      await sendAsWallet(pg.connection, wallet, await meteoraSwap(pool, wallet.publicKey, MINTS.wsol, spare));
      await unwrapSol(pg.connection, wallet);
    }
  }
  delete entry.position;
  pg.save();
  heading("What happened");
  line(`Position closed; the liquidity and fees are back in stealth wallet #${number}: ${await walletBalances(pg, wallet.publicKey)}`);
  next([`./scripts/playground.sh reshield ${number}     (put it all back into the pool as one note)`]);
}

async function trade(pg: Playground, args: string[]) {
  const rounds = Number(args[0] ?? 4);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) fail("usage: ./scripts/playground.sh trade [1-20]");
  const trader = loadKeypair("trader") ?? fail("The trader's key is missing; restart with ./scripts/playground.sh up");
  const signer = new anchor.Wallet(trader);
  heading(`Another trader swaps back and forth ${rounds} time(s) on Orca ZEC/USDC and Meteora ZEC/SOL...`);
  const market = await loadOrcaMarket(pg.connection, signer, MARKETS.orca.zecUsdc);
  const pool = await loadMeteoraMarket(pg.connection, MARKETS.meteora.zecSol);
  for (let round = 0; round < rounds; round++) {
    await sendBuilderAsWallet(pg.connection, signer, await orcaSwap(market, MINTS.zec, 50_000_000n));
    await sendBuilderAsWallet(pg.connection, signer, await orcaSwap(market, MINTS.usdc, await pg.tokenBalance(trader.publicKey, MINTS.usdc)));
    await sendAsWallet(pg.connection, signer, await meteoraSwap(pool, trader.publicKey, MINTS.zec, 50_000_000n));
    await sendAsWallet(pg.connection, signer, await meteoraSwap(pool, trader.publicKey, MINTS.wsol, 3_000_000_000n));
  }
  heading("What happened");
  line("Each swap through a position's range paid it a share of the pool's fee.");
  next(["./scripts/playground.sh lp fees <wallet#>"]);
}

async function reshield(pg: Playground, args: string[]) {
  const [walletArg, assetArg] = positional(args);
  const { number, entry, wallet } = pg.stealthWallet(walletArg);
  if (entry.position) fail(`Close wallet #${number}'s position first: ./scripts/playground.sh lp close ${number}`);
  const asset = assetNamed(assetArg);
  if (asset === ASSETS.sol) fail("A stealth wallet's SOL pays its own fees, so only its ZEC or USDC goes back in: reshield <wallet#> [zec|usdc]");
  const held = await pg.tokenBalance(wallet.publicKey, asset.mint);
  if (held === 0n) fail(`Wallet #${number} holds no ${asset.label}.`);

  heading(`Shielding all ${units(asset, held)} in stealth wallet #${number} as one new note...`);
  const instruction = await shieldInstruction({
    program: pg.program,
    depositor: wallet.publicKey,
    viewing: await pg.viewing,
    tree: (await pg.notes.sync(asset.assetId)).tree,
    assetId: asset.assetId,
    amount: held,
  });
  const signature = await sendAsWallet(
    pg.connection,
    wallet,
    new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), instruction)
  );
  heading("What happened");
  line(`A new ${units(asset, held)} note is yours, in the ${asset.label} pool — any amount, so nothing is left behind.`);
  line(`left in stealth wallet #${number}: ${await walletBalances(pg, wallet.publicKey)}`);
  await pg.showSolanaPublic(signature);
  line("the shield is public (this wallet, this amount), but a later spend of any note in the pool can't be traced to it");
  next(["./scripts/playground.sh notes", "./scripts/playground.sh exit <note>"]);
}

async function exit(pg: Playground, args: string[]) {
  const [ref, addressArg] = positional(args);
  const spend = await pg.unspentNote(ref, "exit <note, e.g. ZEC-52> [zcash address] [--amount X]");
  const fee = await pg.publishedFee(spend.asset);
  const amount = amountFlag(args, spend.asset) ?? spend.note.note.amount - fee;
  if (amount <= 0n || amount + fee > spend.note.note.amount) {
    fail(`${spend.ref} holds ${units(spend.asset, spend.note.note.amount)}: an exit of it can pay at most that less the ${units(spend.asset, fee)} fee.`);
  }
  const address = addressArg ?? (await pg.zcash.newAddress(pg.zcash.userWallet, pg.stack.userAccount));

  heading("Proving you own a note in the pool, without revealing which one or how much...");
  const { signature, operation } = await pg.submitJoinSplit(
    spend,
    { action: OpAction.ExitToZcash, zcashAddress: address },
    amount + fee,
    fee
  );
  pg.user.exits.push({ note: spend.ref, address, operation: operation.toBase58() });
  pg.save();

  heading("What happened");
  line(`${spend.ref} asked the federation to pay ${units(spend.asset, amount)} to ${addressArg ? "that address" : "a fresh address in your Zcash wallet"}.`);
  if (spend.asset !== ASSETS.zec) line(`It is paid in ZEC, at the oracle price for ${spend.asset.label} when the payout goes out.`);
  line("The request and the address are encrypted to the federation's key; only the federation can read them.");
  await pg.showSolanaPublic(signature);
  line("public: an operation on the pool, its amount leaving, and when — not that it's an exit, not which note, not where it pays");

  heading("Waiting for the federation to pay it from its Zcash stock and settle the operation...");
  const settlement = await pg.waitForSettlement(operation);
  if (!settlement) {
    line("not paid yet — see ./scripts/playground.sh logs (exits can wait for others to batch with, for stock, or for the settle delay)");
  } else {
    line("Paid, shielded. The settlement moved what left the pool to the federation, reimbursing its Zcash stock.");
    await pg.showSolanaPublic(settlement);
  }
  next([
    "./scripts/playground.sh mine 1      (the payment is mined into your wallet)",
    "./scripts/playground.sh zcash",
  ]);
}

async function zcashWallet(pg: Playground) {
  const { userWallet } = pg.zcash;
  const labels = new Map<string, string>([[pg.stack.userAddress, "your funding address"]]);
  for (const sent of pg.user.deposits) labels.set(sent.refundAddress, `refund for your ${zec(sent.amountZat)} deposit`);
  for (const exited of pg.user.exits) labels.set(exited.address, `exit payout for ${exited.note}`);
  heading("Your Zcash wallet (your own Zallet)");
  line(`spendable now: ${zec(await pg.zcash.spendableZat(userWallet, pg.stack.userAccount))}`);
  const balances = await userWallet.call<any>("z_getbalances", []);
  const account = balances.accounts.find((entry: any) => entry.account_uuid === pg.stack.userAccount);
  const pending = BigInt(account?.total?.pending?.valueZat ?? 0);
  if (pending > 0n) line(`not spendable yet: ${zec(pending)} still arriving or confirming (mine a block or two)`);
  const unspent = (await userWallet.listUnspent(0)).filter((note) => note.account_uuid === pg.stack.userAccount);
  let change = 0n;
  let earlier = 0n;
  for (const note of unspent) {
    const label = note.address ? labels.get(note.address) : undefined;
    if (note.walletInternal || !note.address) change += BigInt(note.valueZat);
    else if (!label) earlier += BigInt(note.valueZat);
    else line(`${zec(note.valueZat)} at ${short(note.address, 14)}: ${label} (${note.confirmations} conf)`);
  }
  if (change > 0n) line(`${zec(change)} in change from your own sends`);
  if (earlier > 0n) line(`${zec(earlier)} received before this playground started`);
  next(["./scripts/playground.sh observe <txid>     (what the chain shows for any Zcash transaction)"]);
}

async function observe(pg: Playground, args: string[]) {
  const id = args[0] ?? fail("usage: ./scripts/playground.sh observe <zcash txid | solana signature>");
  if (!/^[0-9a-f]{64}$/i.test(id)) return pg.showSolanaPublic(id);

  let tx: any;
  try {
    tx = await pg.zcash.node.call("getrawtransaction", [id, 1]);
  } catch {
    return fail("The Zcash node doesn't know that transaction.");
  }
  heading("Zcash, as the node shows it (the node holds no keys)");
  line(`height ${tx.height ?? "(unmined)"}; transparent inputs ${tx.vin?.length ?? 0}, outputs ${tx.vout?.length ?? 0}`);
  for (const [pool, bundle] of [
    ["orchard", tx.orchard],
    ["ironwood", tx.ironwood],
  ] as const) {
    if (!bundle?.actions?.length) continue;
    line(`${pool}: ${bundle.actions.length} actions, net value ${zec(bundle.valueBalanceZat)} (the fee)`);
    for (const action of bundle.actions) {
      line(`  nullifier ${short(action.nullifier, 8)}  commitment ${short(action.cmx, 8)}  ciphertext ${action.encCiphertext.length / 2} bytes`);
    }
  }
  const view = async (wallet: typeof pg.zcash.userWallet, account: string, who: string) => {
    heading(`What ${who} can decrypt`);
    let decrypted: any;
    try {
      decrypted = await wallet.viewTransaction(id);
    } catch (err) {
      if (err instanceof ZalletRpcError) return line("nothing: the transaction isn't theirs");
      throw err;
    }
    const outputs = (decrypted.outputs ?? []).filter((output: any) => output.account_uuid === account);
    const spends = (decrypted.spends ?? []).filter((spend: any) => spend.account_uuid === account);
    if (outputs.length === 0 && spends.length === 0) return line("nothing: none of it is theirs");
    for (const spend of spends) line(`spent their note of ${zec(spend.valueZat)}`);
    for (const output of outputs) {
      const memo = output.memoStr ? `, memo "${short(output.memoStr, 24)}"` : "";
      line(`received ${zec(output.valueZat)}${output.walletInternal ? " (change)" : ""}${memo}`);
    }
  };
  await view(pg.zcash.userWallet, pg.stack.userAccount, "your wallet");
  await view(pg.zcash.federationWallet, pg.stack.federationAccount, "the federation's wallet");
}

async function privacy(pg: Playground, args: string[] = []) {
  let target = pg.identity.publicKey;
  if (args[0]) {
    try {
      target = new PublicKey(args[0]);
    } catch {
      fail(`"${args[0]}" isn't a Solana address. Usage: ./scripts/playground.sh privacy [your wallet address]`);
    }
  }
  const ownWallet = target.equals(pg.identity.publicKey);
  const you = target.toBase58();
  const labels = pg.labels();
  if (!ownWallet) labels.set(pg.identity.publicKey.toBase58(), "the playground's own CLI wallet");
  labels.set(you, "YOU");
  const name = (key: string) => labels.get(key) ?? short(key, 6);
  const when = (tx: DecodedTx) => (tx.time ? new Date(tx.time * 1000).toLocaleTimeString() : "");
  const decodeAll = async (signatures: string[]) => {
    const out: DecodedTx[] = [];
    for (let i = 0; i < signatures.length; i += 25) {
      const batch = await Promise.all(signatures.slice(i, i + 25).map((sig) => decodeTx(pg.connection, pg.program as any, sig)));
      out.push(...batch.filter((tx): tx is DecodedTx => tx !== null && !tx.failed));
    }
    return out;
  };

  heading(`1. Your wallet (${short(you, 6)}) — every transaction here is public AND tied to you`);
  const mine = await decodeAll(await historyOf(pg.connection, target));
  const shieldedAny: { mint: string; amount: bigint }[] = [];
  const poolOwners = new Set(Object.values(ASSETS).map((asset) => splPoolAssetPda(pg.programId, asset.assetId).toBase58()));
  for (const tx of mine) {
    const yours = tx.moves.filter((m) => m.owner === you).map((m) => tokenAmount(m.mint, m.delta));
    line(`${when(tx)}  ${summarize(tx)}${yours.length ? `  [you: ${yours.join(", ")}]` : ""}`);
    if (tx.steps.some((s) => s.name === "poolDepositAsset")) {
      const into = tx.moves.find((m) => poolOwners.has(m.owner) && m.delta > 0n);
      if (into) shieldedAny.push({ mint: into.mint, amount: into.delta });
    }
  }
  const shielded = shieldedAny.filter((s) => s.mint === MINTS.zec.toBase58()).map((s) => s.amount);
  if (mine.length === 0) line("(nothing yet)");

  heading("The shielded pools (ZEC, SOL, USDC) — what enters and leaves, in public");
  const crossings: { label: string; tx: DecodedTx; mint: string; delta: bigint }[] = [];
  for (const asset of Object.values(ASSETS)) {
    const owner = splPoolAssetPda(pg.programId, asset.assetId).toBase58();
    const txs = await decodeAll(await historyOf(pg.connection, poolAssetVaultPda(pg.programId, asset.assetId)));
    const moves = txs.flatMap((tx) =>
      tx.moves.filter((m) => m.owner === owner && m.delta !== 0n).map((m) => ({ label: asset.label, tx, mint: m.mint, delta: m.delta }))
    );
    crossings.push(...moves);
    const ins = moves.filter((m) => m.delta > 0n).length;
    line(`${asset.label}: ${ins} in, ${moves.length - ins} out — who owns each note, and its size, stays hidden`);
    for (const { tx, mint, delta } of moves) {
      line(`  ${when(tx)}  ${delta > 0n ? "in " : "out"} ${tokenAmount(mint, delta)}  signed by ${name(tx.signer)}`);
    }
  }

  const close = (a: bigint, b: bigint) => (a > b ? a - b : b - a) * 200n <= b; // within 0.5%
  const checks: string[] = [];
  for (const [i, { vaultId, pair, asset }] of PLAYGROUND_VAULTS.entries()) {
    const pool = liquidityVaultPda(pg.programId, vaultId).toBase58();
    heading(`2${"abcdefgh"[i]}. The ${pair} private pool — public, but does anything point to you?`);
    const poolTxs = await decodeAll(await historyOf(pg.connection, new PublicKey(pool)));
    const conversions = poolTxs.filter((tx) => tx.steps.some((s) => s.name === "shieldedVaultOp"));
    const signers = [...new Set(conversions.map((tx) => name(tx.signer)))];
    const into = conversions.filter((tx) => tx.steps.some((s) => s.name === "shieldedVaultOp" && s.args.inType === "0")).length;
    line(`${conversions.length} deposits/withdrawals, all signed by: ${signers.join(", ") || "—"}`);
    line(`  ${into} into the pool, ${conversions.length - into} out — amounts: hidden in every one (proof + ciphertext only)`);
    line(`  most of these are decoys the relayer sends every window; from outside they look the same as yours`);
    const nets = poolTxs
      .map((tx) => ({ tx, net: BigInt(tx.steps.find((s) => s.name === "netVaultWindow")?.args.netValue ?? "0") }))
      .filter(({ tx, net }) => net !== 0n && tx.steps.some((s) => s.name === "netVaultWindow"));
    const windows = poolTxs.filter((tx) => tx.steps.some((s) => s.name === "netVaultWindow")).length;
    line(`${windows} windows closed; ${nets.length} had a non-zero net — the ONLY amounts this pool makes public:`);
    for (const { tx, net } of nets) line(`  ${when(tx)}  net ${tokenAmount(asset.mint.toBase58(), net)} moved into/out of Orca`);

    const signed = poolTxs.filter((tx) => tx.signer === you).length;
    const named = poolTxs.filter((tx) => tx.accounts.includes(you)).length;
    checks.push(`${signed === 0 ? "✔" : "✘"} your wallet signed ${signed} of the ${pair} pool's ${poolTxs.length} transactions`);
    checks.push(`${named === 0 ? "✔" : "✘"} your wallet's address appears in ${named} of them`);
    const matches = nets.filter(({ net }) => shielded.some((amount) => close(net < 0n ? -net : net, amount)));
    if (shieldedAny.length === 0) continue;
    if (shielded.length === 0) checks.push(`– you haven't shielded ZEC from this wallet, so no ${pair} pool net can match it`);
    else if (matches.length === 0)
      checks.push(`✔ no ${pair} pool net matches an amount your wallet shielded (${shielded.map((a) => tokenAmount(MINTS.zec.toBase58(), a).slice(1)).join(", ")})`);
    else {
      checks.push(`⚠ ${matches.length} ${pair} pool net(s) match an amount your wallet shielded in public:`);
      for (const { tx, net } of matches) checks.push(`    ${when(tx)} net ${tokenAmount(MINTS.zec.toBase58(), net)} ≈ your shield — an observer can pair them`);
    }
  }

  heading("3. The checks");
  for (const check of checks) line(check);
  if (shieldedAny.length === 0) line("– you haven't shielded from this wallet, so no public amount is tied to it");
  const leftAsShielded = crossings.filter(
    ({ mint, delta, tx }) => delta < 0n && tx.signer !== you && shieldedAny.some((s) => s.mint === mint && close(-delta, s.amount))
  );
  if (shieldedAny.length > 0) {
    if (leftAsShielded.length === 0) line("✔ nothing has left a shielded pool in the amount your wallet shielded");
    else {
      line(`⚠ ${leftAsShielded.length} payout(s) left a shielded pool in about the amount your wallet shielded:`);
      for (const { label, tx, mint, delta } of leftAsShielded) {
        line(`    ${when(tx)} ${label} out ${tokenAmount(mint, delta)} ≈ your shield — withdraw a different amount, or later, to break the pair`);
      }
    }
  }
  // Who else is here? The public shields into any of the pools, by signer.
  const shielders = new Set(
    crossings.filter(({ tx }) => tx.steps.some((s) => s.name === "poolDepositAsset")).map(({ tx }) => tx.signer)
  );
  const others = [...shielders].filter((key) => key !== you && key !== pg.stack.operator).length;
  line(
    others === 0
      ? "⚠ nobody but you (and the federation, for Zcash deposits) has put anything in — so every net above is you. Privacy here needs other people's money in the same pool."
      : `✔ ${others} other wallet(s) have shielded into the pool too — nets mix your amounts with theirs`
  );

  heading("4. Your own crossings — what your amounts and times give away");
  if (!ownWallet) {
    line("– skipped for a browser wallet: this needs its notes and stealth wallets, which only that browser holds.");
    line("  Check its withdrawals by hand: ./scripts/playground.sh observe <signature> on each one.");
    next(["./scripts/playground.sh observe <signature>   explain any one transaction"]);
    return;
  }
  const NEARBY_SECONDS = 600;
  const assetOf = (mint: string) => Object.values(ASSETS).find((asset) => asset.mint.toBase58() === mint);
  const publicMoves: PublicMove[] = crossings.map(({ label, tx, delta }) => ({ asset: label, time: tx.time, delta, signature: tx.signature }));
  const poolOwnerSet = new Set(Object.values(ASSETS).map((asset) => splPoolAssetPda(pg.programId, asset.assetId).toBase58()));
  const payouts: (PublicMove & { owner: string })[] = crossings
    .filter(({ delta }) => delta < 0n)
    .flatMap(({ label, tx, mint }) =>
      tx.moves
        .filter((m) => m.mint === mint && m.delta > 0n && !poolOwnerSet.has(m.owner))
        .map((m) => ({ asset: label, time: tx.time, delta: -m.delta, signature: `${tx.signature}:${m.owner}`, owner: m.owner }))
    );
  const myCommitments = new Set<string>();
  for (const asset of Object.values(ASSETS)) {
    for (const leaf of (await pg.notes.sync(asset.assetId)).owned) myCommitments.add(leaf.note.commitment.toString(16).padStart(64, "0"));
  }
  const myStealth = new Set(pg.user.stealthWallets.map((w) => w.destination));
  const myExits = new Set(pg.user.exits.map((e) => e.operation));
  const report = async (what: string, move: PublicMove, crowd: PublicMove[], mint: string) => {
    const asset = assetOf(mint);
    const fee = asset ? await pg.publishedFee(asset).catch(() => 0n) : 0n;
    const sizes = asset ? commonSizeUnits(asset.label, ASSET_DECIMALS[asset.label]) : [];
    const kind = amountKind(move.delta, sizes, fee);
    const { sameAmount, nearby } = crowdOf(move, crowd, NEARBY_SECONDS);
    const shown = `${when({ time: move.time } as DecodedTx)}  ${what} ${tokenAmount(mint, move.delta < 0n ? -move.delta : move.delta).slice(1)}`;
    const exposed = kind === "odd" && sameAmount === 0;
    line(`${exposed ? "⚠" : kind === "odd" || sameAmount === 0 ? "–" : "✔"} ${shown}`);
    line(
      `    ${kind === "odd" ? "not a common size" : kind === "common" ? "a common size" : "a common size plus the fee"}; ` +
        `${sameAmount === 0 ? "no other move shows this amount" : `${sameAmount} other move(s) show the same amount`}; ` +
        `${nearby} other(s) within ${NEARBY_SECONDS / 60} min`
    );
    if (exposed) line("    anyone who knows this amount (who you paid, or who paid you) finds this move — use a common size");
  };
  let anyMine = false;
  for (const c of crossings) {
    const move = publicMoves.find((m) => m.signature === c.tx.signature && m.delta === c.delta)!;
    if (c.delta > 0n && c.tx.commitments.some((hex) => myCommitments.has(hex))) {
      anyMine = true;
      const via = c.tx.signer === you ? "shield from your wallet" : myStealth.has(c.tx.signer) ? "re-shield from your stealth wallet" : "Zcash deposit, funded by the federation";
      await report(`${c.label} in  (${via})`, move, publicMoves, c.mint);
    }
    if (c.delta < 0n && c.tx.accounts.some((key) => myExits.has(key))) {
      anyMine = true;
      line(`✔ ${when(c.tx)}  ${c.label} out — your exit, settled inside a batch of ${tokenAmount(c.mint, -c.delta).slice(1)}: its own amount isn't public`);
    }
  }
  for (const payout of payouts.filter((p) => myStealth.has(p.owner))) {
    anyMine = true;
    const mint = crossings.find((c) => payout.signature.startsWith(c.tx.signature))!.mint;
    await report(`${payout.asset} out (withdrawal to your stealth wallet ${short(payout.owner, 4)})`, payout, payouts, mint);
  }
  if (!anyMine) line("– none of the public crossings are yours yet");
  line("(✔ common size among others · – one weakness · ⚠ one of a kind: pairable by amount alone)");
  next(["./scripts/playground.sh observe <signature>   explain any one transaction"]);
}

async function status(pg: Playground) {
  heading("Playground");
  const height = await pg.zcash.height();
  const [federationSync, userSync] = await Promise.all(
    [pg.zcash.federationWallet, pg.zcash.userWallet].map((wallet) => wallet.call<any>("getwalletstatus", []))
  );
  line(`Zcash height ${height}; federation wallet synced to ${federationSync.fully_synced_height ?? "?"}, yours to ${userSync.fully_synced_height ?? "?"}`);
  const run = readJson<{ finishedAt: number }>("run.json");
  line(run ? `the federation last ran ${Math.round((Date.now() - run.finishedAt) / 1000)}s ago` : "the federation hasn't run yet");
  const published = await pg.federationStatus();
  line(`fees: entry ${bps(published.entry.feeBps)}, exit ${bps(published.exit.feeBps)}`);
  line(`you: ${pg.user.deposits.length} deposit(s), ${pg.user.stealthWallets.length} stealth wallet(s), ${pg.user.exits.length} exit(s)`);
  const logFile = playgroundPath("federation.log");
  if (existsSync(logFile)) {
    heading("Latest from the federation");
    for (const entry of readFileSync(logFile, "utf8").trim().split("\n").slice(-8)) line(entry);
  }
}

function help() {
  console.log(`
You're a Zcash user moving money through the bridge. A typical walk-through:

  ./scripts/playground.sh price                 the fees, and where to send a deposit
  ./scripts/playground.sh deposit 0.1 [sol|usdc]   a 0.1 ZEC note from your Zcash wallet, fee on top (--print to send it yourself)
  ./scripts/playground.sh mine 10               mine Zcash blocks; shows what the federation did
  ./scripts/playground.sh notes                 your notes (e.g. ZEC-52) and deposits on their way
  ./scripts/playground.sh withdraw <note> [--amount X]   pay a note out to a fresh stealth wallet (a common size unless you say)
  ./scripts/playground.sh wallets               your stealth wallets and balances
  ./scripts/playground.sh self-settle [--now]   withdrawals the federation hasn't paid in a day: settle them yourself
  ./scripts/playground.sh lp open <wallet#> orca|meteora
  ./scripts/playground.sh trade [rounds]        someone else trades through the pools
  ./scripts/playground.sh lp fees <wallet#>
  ./scripts/playground.sh lp close <wallet#>
  ./scripts/playground.sh reshield <wallet#> [zec|usdc]   all of it back into the pool, as one note
  ./scripts/playground.sh exit <note> [address] [--amount X]   the federation pays it out to your Zcash wallet
  ./scripts/playground.sh zcash                 your Zcash wallet: refunds and payouts
  ./scripts/playground.sh observe <txid|signature>   what the public, you and the federation each see
  ./scripts/playground.sh privacy [address]     audit everything public: can anyone tie the pool back to you (or to a browser wallet)?
  ./scripts/playground.sh status

  ./scripts/playground.sh up | down | logs
`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "help") return help();
  const pg = new Playground(command === "observe" || command === "privacy" || command === "self-settle");
  const commands: Record<string, (pg: Playground, args: string[]) => Promise<unknown>> = {
    price,
    deposit,
    mine,
    notes,
    withdraw,
    wallets,
    "self-settle": selfSettle,
    lp,
    trade,
    reshield,
    exit,
    zcash: zcashWallet,
    observe,
    privacy,
    status,
  };
  const run = commands[command] ?? fail(`Unknown command "${command}". See ./scripts/playground.sh help`);
  await run(pg, args);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof UserError ? `\n${err.message}` : err);
    process.exit(1);
  });
