import * as http from "http";
import * as anchor from "@coral-xyz/anchor";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { AssetLeafIndexer } from "../federation/leaf_indexer";
import { OwnAssetNotes, shieldToSelf } from "../federation/own_notes";
import { OpAction } from "../federation/op_payload";
import { FederationState } from "../federation/state";
import { encodeAssetDepositMemo } from "../federation/memo";
import { deriveNoteAddress } from "./join_split";
import { NOTE_TYPE_VALUE, liquidityVaultPda, vaultConversionRate } from "./vault_op";
import { buildVaultOpRequest } from "./vault_op_request";
import { buildJoinSplitRequest } from "./join_split_request";
import { noteSeedFromKeypair } from "./note_derivation";
import { ALL_PLAYGROUND_VAULTS, ASSETS, SOLANA_RPC_URL, Stack, loadIdl, loadKeypair, playgroundPath, readJson } from "./playground_common";
import { RegtestZcash } from "./regtest_zcash";

const ZEC = ASSETS.zec;
const SHIELD = 6_000_000n;
const BAD_EXIT = 2_000_000n; // what the user gets back: owed less the fee
const GOOD_EXIT = 2_000_000n;
/// The playground's rounding steps (playground_serve.ts), by asset.
const NET_STEP = BigInt(process.env.PLAYGROUND_NET_STEP_ZAT ?? 10_000_000);
const SOL_NET_STEP = BigInt(process.env.PLAYGROUND_SOL_NET_STEP_LAMPORTS ?? LAMPORTS_PER_SOL);
const STEP_OF_ASSET = new Map([
  [ASSETS.zec.assetId, NET_STEP],
  [ASSETS.sol.assetId, SOL_NET_STEP],
]);
const stepOfVault = (vaultId: number) => STEP_OF_ASSET.get(ALL_PLAYGROUND_VAULTS.find((v) => v.vaultId === vaultId)!.asset.assetId)!;
/// Deposits deliberately off each grid (0.1 ZEC, 1 SOL), so an exact net would show.
const VAULT_DEPOSITS = [
  { vaultId: 1, asset: ASSETS.zec, amount: 3_000_000n, label: "0.03 ZEC" },
  { vaultId: 3, asset: ASSETS.sol, amount: 500_000_000n, label: "0.5 SOL" },
];
/// Longer than a window, the settle delay and a few federation runs.
const SCENARIO_TIMEOUT_MS = 8 * 60_000;

const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const results: { name: string; ok: boolean; detail: string }[] = [];
function report(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

/// Polls `check` until it returns a value, or gives up with null.
function postHeld(url: string, body: unknown): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: "POST", headers: { "content-type": "application/json" } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const status = response.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) });
      });
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, timeoutMs = SCENARIO_TIMEOUT_MS): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as T;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(3_000);
  }
  log(`  gave up waiting for ${what}${lastError ? ` (last error: ${lastError})` : ""}`);
  return null;
}

async function main() {
  const stack = readJson<Stack>("stack.json");
  if (!stack) throw new Error("no .playground/stack.json — start ./scripts/playground.sh up --prod first");
  const user = loadKeypair("user");
  if (!user) throw new Error("no playground user key");
  const connection = new Connection(SOLANA_RPC_URL, "confirmed");
  const program = new anchor.Program<SolZcashBridge>(
    loadIdl(),
    new anchor.AnchorProvider(connection, new anchor.Wallet(user), { commitment: "confirmed" })
  );
  const zcash = new RegtestZcash();
  const state = () => new FederationState(playgroundPath("federation-state.json"));

  // A note key of the user's own, apart from the app's derivation.
  const viewing = await deriveNoteAddress(
    createHash("sha512").update(Buffer.concat([Buffer.from("e2e-processes-v1"), noteSeedFromKeypair(user)])).digest()
  );
  const leaves = new AssetLeafIndexer(connection, program.programId, { refreshIntervalMs: 0 });
  const notes = new OwnAssetNotes({ programId: program.programId, leaves, viewing: Promise.resolve(viewing) });
  const unspent = async () => notes.unspent(await notes.sync(ZEC.assetId));
  const compliancePublicKey = Buffer.from(stack.complianceRawPubHex, "hex");
  const relayer = new PublicKey(stack.relayer);
  const miner = setInterval(() => void zcash.mine(1).catch(() => undefined), 20_000);

  const submit = async (zcashAddress: string, amount: bigint) => {
    const synced = await notes.sync(ZEC.assetId);
    const input = notes.unspent(synced).sort((a, b) => (a.note.amount < b.note.amount ? 1 : -1))[0];
    if (!input || input.note.amount < amount + ZEC.minFee) throw new Error("no note big enough");
    const body = await buildJoinSplitRequest(
      { assetId: ZEC.assetId, inputs: [{ note: input.note, leafIndex: input.leafIndex }], tree: synced.tree },
      {
        viewing,
        intent: { action: OpAction.ExitToZcash, zcashAddress },
        compliancePublicKey,
        relayer,
        fee: ZEC.minFee,
        owed: amount + ZEC.minFee,
      }
    );
    const response = await postHeld(`${stack.relayerUrl}/v1/join-split`, body);
    const answer = (await response.json()) as { signature?: string; error?: string };
    if (!response.ok || !answer.signature) throw new Error(`relayer refused: ${answer.error ?? response.status}`);
    return answer.signature;
  };
  /// The exit's op record closes when the federation settles it.
  const opClosed = (opId: string) => async () => state().isOpSettled(opId) && (await connection.getAccountInfo(new PublicKey(opId))) === null;

  const nettings = () =>
    readFileSync(playgroundPath("federation.log"), "utf8")
      .split("\n")
      .map((line) => line.match(/\[run\] (\S+) vault (\d+): netted window (\d+) — .*net (-?\d+) value/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => ({ at: Date.parse(m[1]), vaultId: Number(m[2]), window: Number(m[3]), net: BigInt(m[4]) }));

  const depositIntoNewVault = async ({ vaultId, asset, amount, label }: (typeof VAULT_DEPOSITS)[number]) => {
    const step = stepOfVault(vaultId);
    const own = new OwnAssetNotes({
      programId: program.programId,
      leaves: new AssetLeafIndexer(connection, program.programId, { refreshIntervalMs: 0 }),
      viewing: Promise.resolve(viewing),
      types: [NOTE_TYPE_VALUE, BigInt(vaultId)],
    });
    const vaultPda = liquidityVaultPda(program.programId, vaultId);
    const totalsNow = async () => {
      const account: any = await (program.account as any).liquidityVault.fetch(vaultPda);
      return {
        totalShares: BigInt(account.totalShares.toString()),
        deployed: BigInt(account.deployed.toString()),
        withdrawFeeBps: BigInt(account.withdrawFeeBps ?? 0),
      };
    };
    const freshAtStart = (await totalsNow()).totalShares === 0n;
    if (asset.mint.equals(NATIVE_MINT)) {
      // SOL is shielded from wrapped SOL, like any other token.
      const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, user.publicKey);
      await (program.provider as anchor.AnchorProvider).sendAndConfirm(
        new Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(user.publicKey, wsol, user.publicKey, NATIVE_MINT),
          SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: wsol, lamports: amount }),
          createSyncNativeInstruction(wsol)
        )
      );
    }
    await shieldToSelf({ program, wallet: user, viewing, tree: (await own.sync(asset.assetId)).tree, assetId: asset.assetId, amount });
    const depositNote = await until(`the ${label} note`, async () =>
      own.unspent(await own.sync(asset.assetId)).find((leaf) => leaf.note.amount === amount)
    );
    let landedAt = 0;
    let vaultError = "";
    for (let attempt = 1; attempt <= 6 && depositNote && !landedAt; attempt++) {
      const synced = await own.sync(asset.assetId);
      const { request } = await buildVaultOpRequest({
        vaultId,
        direction: "allocate",
        inputs: [{ note: depositNote.note, leafIndex: depositNote.leafIndex }],
        tree: synced.tree,
        rate: vaultConversionRate(await totalsNow(), "allocate"),
        viewing,
        compliancePublicKey,
        signer: new PublicKey(stack.operator),
      });
      const response = await postHeld(`${stack.relayerUrl}/v1/vault-op`, request);
      const answer = (await response.json()) as { signature?: string; error?: string };
      if (response.ok && answer.signature) landedAt = Date.now();
      else {
        vaultError = answer.error ?? String(response.status);
        log(`  vault ${vaultId}: attempt ${attempt} refused (${vaultError}); proving again`);
        await sleep(3_000);
      }
    }
    const shares = landedAt
      ? await until(`the vault ${vaultId} share note`, async () =>
          own.unspent(await own.sync(asset.assetId), BigInt(vaultId)).find((leaf) => leaf.note.amount > 0n)
        )
      : null;
    const userWindow = landedAt
      ? await until(`vault ${vaultId}'s window holding the deposit to be netted`, async () =>
          nettings().find((n) => n.vaultId === vaultId && n.at > landedAt)
        )
      : null;
    const firstNetted = nettings().find((n) => n.vaultId === vaultId && n.window === 0);
    const heldThroughFirst = !freshAtStart || (!!firstNetted && landedAt > firstNetted.at);
    const pair = ALL_PLAYGROUND_VAULTS.find((v) => v.vaultId === vaultId)!.pair;
    report(
      `deposit into a new vault (${pair})`,
      !!landedAt && !!shares && heldThroughFirst && !!userWindow && userWindow.net % step === 0n,
      landedAt
        ? `${label}: held through window 0: ${heldThroughFirst} (vault new at start: ${freshAtStart}); ` +
            `${shares ? `${shares.note.amount} shares received` : "NO shares"}; ` +
            `its window ${userWindow ? `${userWindow.window} netted ${userWindow.net} (step ${step})` : "never netted"}`
        : `never landed (${vaultError})`
    );
  };
  log(`0. depositing ${VAULT_DEPOSITS.map((d) => `${d.label} into vault ${d.vaultId}`).join(" and ")}, while both are brand new`);
  await Promise.all(VAULT_DEPOSITS.map(depositIntoNewVault));

  log("1. shielding 0.06 ZEC from the user's wallet into the asset pool");
  await shieldToSelf({ program, wallet: user, viewing, tree: (await notes.sync(ZEC.assetId)).tree, assetId: ZEC.assetId, amount: SHIELD });
  const shielded = await until("the shielded note", async () => (await unspent()).find((leaf) => leaf.note.amount === SHIELD));
  report("shield", !!shielded, shielded ? `note of ${SHIELD} zat at leaf ${shielded.leafIndex}` : "the note never appeared");

  // 1b. Zcash → a SOL note, and → a USDC note.
  log("1b. 0.05 ZEC from the user's own Zcash wallet into the SOL pool, and 0.05 into the USDC pool");
  const intoPool = async (asset: typeof ASSETS.sol, sentZat: bigint) => {
    const own = new OwnAssetNotes({
      programId: program.programId,
      leaves: new AssetLeafIndexer(connection, program.programId, { refreshIntervalMs: 0 }),
      viewing: Promise.resolve(viewing),
    });
    const before = new Set(own.unspent(await own.sync(asset.assetId)).map((leaf) => leaf.leafIndex));
    const memo = encodeAssetDepositMemo({
      assetId: asset.assetId,
      notePubkey: Buffer.from(viewing.address.notePubkey.toString(16).padStart(64, "0"), "hex"),
      viewPubkey: viewing.address.viewPubkey,
    });
    await zcash.send(zcash.userWallet, stack.userAddress!, [
      { address: stack.federationAddress, amountZat: sentZat, memoHex: Buffer.from(memo, "utf8").toString("hex") },
    ]);
    return { asset, sentZat, own, before };
  };
  // One after the other: the second send spends the first's change.
  const sends = [await intoPool(ASSETS.sol, 5_000_000n), await intoPool(ASSETS.usdc, 5_000_000n)];
  await zcash.mine(stack.minConfirmations + 1);
  const info = (await (await fetch(`${stack.relayerUrl}/v1/info`)).json()) as {
    federation?: { markets?: { base: { mint: string }; quote: { mint: string }; price: string }[] };
  };
  const zecMint = ASSETS.zec.mint.toBase58();
  await Promise.all(
    sends.map(async ({ asset, sentZat, own, before }) => {
      const pattern = new RegExp(`: a note of (\\d+) ${asset.label} base units \\((\\d+) zat at the oracle\\) in pool asset ${asset.assetId}`);
      const scheduled = await until(`the federation to fix the ${asset.label} amount`, async () => {
        const match = readFileSync(playgroundPath("federation.log"), "utf8").match(pattern);
        return match ? { units: BigInt(match[1]), zat: BigInt(match[2]) } : null;
      });
      const note = scheduled
        ? await until(`the ${asset.label} note`, async () =>
            own.unspent(await own.sync(asset.assetId)).find((leaf) => !before.has(leaf.leafIndex) && leaf.note.amount === scheduled.units)
          )
        : null;
      const mint = asset.mint.toBase58();
      const market = info.federation?.markets?.find(
        (m) => (m.base.mint === zecMint && m.quote.mint === mint) || (m.base.mint === mint && m.quote.mint === zecMint)
      );
      const perZec = market ? (market.base.mint === zecMint ? Number(market.price) : 1 / Number(market.price)) : null;
      const decimals = asset.label === "SOL" ? 9 : 6;
      const expected = scheduled && perZec ? (Number(scheduled.zat) / 1e8) * perZec * 10 ** decimals : null;
      const offBy = expected && scheduled ? Math.abs(Number(scheduled.units) - expected) / expected : null;
      report(
        `Zcash into the ${asset.label} pool`,
        !!note && offBy !== null && offBy < 0.03,
        scheduled
          ? `${sentZat} zat sent → ${scheduled.units} ${asset.label} base units fixed at the oracle (${scheduled.zat} zat after the fee); ` +
              `${note ? "the user found the note" : "NO note found"}; ` +
              `${offBy === null ? "no market to compare with" : `${(offBy * 100).toFixed(2)}% from the ZEC/${asset.label} pool's price`}`
          : "the federation never scheduled it"
      );
    })
  );

  log("2. exit to an address Zallet rejects (a refund is expected)");
  const before = new Set((await unspent()).map((leaf) => leaf.leafIndex));
  const badSignature = await submit("u1thisisnotazcashaddressatall", BAD_EXIT);
  log(`  sent by the relayer: ${badSignature}`);
  const refund = await until("the refund record", async () => state().exitRefunds().find((r) => r.status === "done" || r.status === "needs_review"));
  const refundNote = await until("the refund note", async () =>
    (await unspent()).find((leaf) => !before.has(leaf.leafIndex) && leaf.note.amount === BAD_EXIT)
  );
  report(
    "exit refund",
    refund?.status === "done" && !!refundNote,
    refund ? `refund ${refund.status} (${refund.reason}); note of ${BAD_EXIT} zat ${refundNote ? "found by the user" : "NOT found"}` : "no refund record"
  );
  const badOp = refund?.opId;
  const badClosed = badOp ? await until("the refunded exit to close", opClosed(badOp)) : null;
  const paidTwice = badOp ? state().isExitPaid(badOp) : false;
  report("refunded exit closes, never paid", !!badClosed && !paidTwice, badClosed ? `record ${badOp} closed into the lump` : "record still open");

  log("3. exit to the user's own Zcash wallet");
  const userAddress = stack.userAddress!;
  const userAccount = stack.userAccount!;
  const notesBefore = new Set((await zcash.notesAt(zcash.userWallet, userAccount, userAddress)).map((n) => `${n.txid}:${n.outindex}`));
  await submit(userAddress, GOOD_EXIT);
  const payout = await until("the Zcash payout", async () =>
    (await zcash.notesAt(zcash.userWallet, userAccount, userAddress)).find((n) => !notesBefore.has(`${n.txid}:${n.outindex}`))
  );
  report("exit paid on Zcash", !!payout, payout ? `${payout.valueZat} zat arrived in ${payout.txid}` : "nothing arrived");
  const goodOp = state()
    .exitPayouts()
    .flatMap((p) => p.payouts.map((x) => x.id))
    .find((id) => id !== badOp);
  const goodClosed = goodOp ? await until("the paid exit to close", opClosed(goodOp)) : null;
  report("paid exit closes", !!goodClosed, goodClosed ? `record ${goodOp} closed` : "record still open");

  log("4. cover value back to the relayer (waits for a slot)");
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, relayer);
  const returned = await until("a cover return", async () => state().coverReturns().find((r) => r.status === "done"));
  const wsolNow = await getAccount(connection, wsol).then((a) => a.amount).catch(() => 0n);
  report(
    "cover return",
    !!returned,
    returned ? `${returned.amount} of asset ${returned.assetId} sent for ${returned.spentZat} zat; relayer wSOL now ${wsolNow}` : "no return in time"
  );

  const logText = readFileSync(playgroundPath("federation.log"), "utf8");
  const roundingOn = /\[serve\].*rounding vault nets/.test(logText);
  const roundingTrouble = logText.split("\n").filter((line) => /\[serve\].*(rounding this window failed|published exact)/.test(line));
  const nettedWindows = (logText.match(/\[run\].*vault \d+: netted window \d+/g) ?? []).length;
  const offGrid = nettings().filter((n) => n.net % stepOfVault(n.vaultId) !== 0n);
  report(
    "vault windows",
    roundingOn && roundingTrouble.length === 0 && nettedWindows >= 2 && offGrid.length === 0,
    `rounding on: ${roundingOn}; windows netted: ${nettedWindows}, off their asset's grid: ${offGrid.length}; rounding failures: ${roundingTrouble.length}` +
      (roundingTrouble.length ? ` — first: ${roundingTrouble[0].slice(0, 160)}` : "")
  );

  clearInterval(miner);
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
