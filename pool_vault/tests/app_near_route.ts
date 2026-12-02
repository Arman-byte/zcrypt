import { assert } from "chai";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  AccountLayout,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createTransferCheckedInstruction,
  decodeTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { NearRoute, decodeShield } from "../federation/near_route";
import { createAnonymousRelayerServer } from "../federation/relayer_server";
import {
  OneClickQuoteResponse,
  ONE_CLICK_ZEC_ON_SOLANA,
  ONE_CLICK_ZEC_ON_ZCASH,
  maxAmountInFor,
  ONE_CLICK_ON_SOLANA,
  oneClickExitQuoteProblem,
  oneClickSignedMessage,
  oneClickQuoteProblem,
  stableStringify,
  verifyOneClickSignature,
} from "../scripts/one_click";
import { NOTE_CIPHERTEXT_LEN, eventAuthorityPda, poolAssetTreePda, poolAssetVaultPda, splPoolAssetPda } from "../scripts/join_split";
import { nearShieldTransaction, shieldSizeFor } from "../app/src/pool/near_shield";
import { exitLamportsNeeded, nearExitTransaction } from "../app/src/pool/near_exit";
import {
  exitStatus,
  inboundStatus,
  refundAddressProblem,
  rememberInboundQuote,
  rememberedInboundQuote,
  rememberExit,
  rememberedExits,
  forgetExit,
  requestExitQuote,
  requestInboundQuote,
} from "../app/src/pool/near_quote";
import { paymentRequestUri } from "../app/src/pool/zip321";
import { zcashAddressProblem } from "../app/src/pool/zcash_address";
import { FakeOneClick } from "../scripts/fake_one_click";
import { zecInQuoteRequest, zecOutQuoteRequest } from "../scripts/one_click";
import type { AssetDepositProof } from "../app/src/pool/asset_deposit";

const idl = JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "sol_zcash_bridge.json"), "utf8"));
const programId = new PublicKey(idl.address);
const zecMint = new PublicKey("A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS");
const ZEC_ASSET = { assetId: 40, mint: zecMint, depositFeeBps: 0, withdrawFeeBps: 0 };
const TENTH = 10_000_000n;

const fixture: OneClickQuoteResponse = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "one_click_quote.json"), "utf8"));
const exitFixture: OneClickQuoteResponse = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "one_click_exit_quote.json"), "utf8"));
const exitExpected = {
  recipient: exitFixture.quoteRequest.recipient,
  refundTo: exitFixture.quoteRequest.refundTo,
  amountIn: TENTH,
};
/// And a USDC one, captured the same day: 10 USDC in, swapped to ZEC.
const usdcFixture: OneClickQuoteResponse = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "one_click_exit_usdc_quote.json"), "utf8"));
const fixtureExpected = {
  recipient: fixture.quoteRequest.recipient,
  refundTo: fixture.quoteRequest.refundTo,
  amountOut: 10_020_000n,
  maxAmountIn: maxAmountInFor(10_020_000n),
};

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (err) {
    assert.match((err as Error).message, pattern);
    return;
  }
  assert.fail(`resolved; expected a rejection matching ${pattern}`);
}

function fakeProof(): AssetDepositProof {
  const bytes = (n: number, fill: number) => Array.from({ length: n }, () => fill);
  return {
    root: bytes(32, 1),
    nullifiers: [bytes(32, 2), bytes(32, 3)],
    commitments: [bytes(32, 4), bytes(32, 5)],
    noteCiphertexts: [Buffer.alloc(NOTE_CIPHERTEXT_LEN, 6).toString("hex"), Buffer.alloc(NOTE_CIPHERTEXT_LEN, 7).toString("hex")],
    proofA: bytes(64, 8),
    proofB: bytes(128, 9),
    proofC: bytes(64, 10),
  };
}

describe("NEAR Intents way in", () => {
  describe("1Click quotes", () => {
    it("verifies 1Click's signature on a real quote", () => {
      assert.isTrue(verifyOneClickSignature(fixture));
      assert.isNull(oneClickQuoteProblem(fixture, fixtureExpected));
    });

    it("refuses a quote whose signed fields were changed", () => {
      const swapped = { ...fixture, quoteRequest: { ...fixture.quoteRequest, recipient: Keypair.generate().publicKey.toBase58() } };
      assert.equal(oneClickQuoteProblem(swapped, fixtureExpected), "the quote isn't signed by 1Click");
      const moved = { ...fixture, quote: { ...fixture.quote, depositAddress: "t1VxFg2UHYT7MtKar4beYq6vSmw952r8AXb" } };
      assert.isFalse(verifyOneClickSignature(moved));
    });

    it("refuses a genuine quote that isn't the one asked for", () => {
      assert.equal(
        oneClickQuoteProblem(fixture, { ...fixtureExpected, recipient: Keypair.generate().publicKey.toBase58() }),
        "the quote pays someone else"
      );
      assert.equal(
        oneClickQuoteProblem(fixture, { ...fixtureExpected, refundTo: "t1VxFg2UHYT7MtKar4beYq6vSmw952r8AXb" }),
        "the quote refunds to an address you didn't give"
      );
      assert.equal(
        oneClickQuoteProblem(fixture, { ...fixtureExpected, amountOut: TENTH }),
        "the quote doesn't deliver exactly the amount asked for"
      );
      assert.match(oneClickQuoteProblem(fixture, { ...fixtureExpected, maxAmountIn: 10_020_000n })!, /more than fees explain/);
    });

    it("sorts keys and drops undefined like json-stable-stringify", () => {
      assert.equal(stableStringify({ b: 1, a: { d: undefined, c: [1, "x"] } }), '{"a":{"c":[1,"x"]},"b":1}');
    });
  });

  describe("relayer", () => {
    const relayerKey = Keypair.generate();
    const feeAccount = getAssociatedTokenAddressSync(zecMint, relayerKey.publicKey);
    const table = new AddressLookupTableAccount({
      key: Keypair.generate().publicKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        authority: relayerKey.publicKey,
        addresses: [
          ComputeBudgetProgram.programId,
          TOKEN_PROGRAM_ID,
          SystemProgram.programId,
          programId,
          PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], programId)[0],
          splPoolAssetPda(programId, ZEC_ASSET.assetId),
          poolAssetTreePda(programId, ZEC_ASSET.assetId),
          poolAssetVaultPda(programId, ZEC_ASSET.assetId),
          eventAuthorityPda(programId),
          zecMint,
          feeAccount,
        ],
      },
    });
    const routeOptions = { wallet: relayerKey, programId, zecMint, zecAssetId: ZEC_ASSET.assetId, lookupTable: table, idl };
    const route = new NearRoute({ connection: {} as Connection, ...routeOptions });
    const near = route.info();
    const stealth = Keypair.generate();
    const blockhash = Keypair.generate().publicKey.toBase58();

    const shield = (overrides: { size?: bigint; payer?: PublicKey } = {}) =>
      nearShieldTransaction({
        programId,
        asset: ZEC_ASSET,
        wallet: stealth.publicKey,
        size: overrides.size ?? TENTH,
        proof: fakeProof(),
        near: overrides.payer ? { ...near, payer: overrides.payer.toBase58() } : near,
        table,
        blockhash,
      });
    /// The app's shield with its instructions changed, recompiled the same way.
    const altered = (change: (instructions: TransactionInstruction[]) => void, payerKey = relayerKey.publicKey) => {
      const { instructions } = TransactionMessage.decompile(shield().message, { addressLookupTableAccounts: [table] });
      change(instructions);
      return new VersionedTransaction(new TransactionMessage({ payerKey, recentBlockhash: blockhash, instructions }).compileToV0Message([table]));
    };
    const problem = (transaction: VersionedTransaction) => {
      const decoded = decodeShield(transaction, table);
      return typeof decoded === "string" ? decoded : route.shieldProblem(decoded);
    };
    const feeFrom = (source: PublicKey, destination: PublicKey, owner: PublicKey, amount: bigint) =>
      createTransferCheckedInstruction(source, zecMint, destination, owner, amount, 8);
    const stealthZec = getAssociatedTokenAddressSync(zecMint, stealth.publicKey, true);

    it("co-signs the app's shield, which fits in a transaction", () => {
      const transaction = shield();
      assert.isNull(problem(transaction));
      transaction.sign([stealth, relayerKey]);
      assert.isAtMost(transaction.serialize().length, 1232);
    });

    it("refuses a shield of any other shape", () => {
      const someone = Keypair.generate().publicKey;
      assert.equal(problem(altered(() => undefined, someone)), "the fee payer isn't this relayer");
      assert.equal(
        problem(altered((ix) => ix.push(SystemProgram.transfer({ fromPubkey: relayerKey.publicKey, toPubkey: someone, lamports: 1 })))),
        "a shield is exactly three instructions"
      );
      assert.equal(problem(shield({ size: TENTH + 1n })), "the note isn't a common size");
      assert.equal(
        problem(altered((ix) => (ix[0] = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 })))),
        "the first instruction isn't a compute limit"
      );
      assert.equal(problem(altered((ix) => (ix[1] = feeFrom(stealthZec, feeAccount, stealth.publicKey, 1n)))), "the shield fee is too small");
      assert.equal(
        problem(altered((ix) => (ix[1] = feeFrom(stealthZec, getAssociatedTokenAddressSync(zecMint, someone), stealth.publicKey, route.shieldFeeZat)))),
        "the shield fee isn't paid to this relayer"
      );
      // The relayer's own ZEC as the fee's source: its signature would pay itself.
      assert.equal(
        problem(altered((ix) => (ix[1] = feeFrom(feeAccount, feeAccount, relayerKey.publicKey, route.shieldFeeZat)))),
        "the shield fee isn't paid by the stealth wallet"
      );
      const unpaid = shield({ payer: someone });
      assert.equal(problem(unpaid), "the fee payer isn't this relayer");
      // A table that isn't the relayer's.
      const otherTable = new AddressLookupTableAccount({ key: someone, state: table.state });
      const elsewhere = new VersionedTransaction(
        new TransactionMessage({
          payerKey: relayerKey.publicKey,
          recentBlockhash: blockhash,
          instructions: TransactionMessage.decompile(shield().message, { addressLookupTableAccounts: [table] }).instructions,
        }).compileToV0Message([otherTable])
      );
      assert.equal(problem(elsewhere), "a shield looks accounts up in this relayer's table only");
    });

    it("reuses the lookup table it saved, and only while it still holds every account", async () => {
      const file = path.join(mkdtempSync(path.join(os.tmpdir(), "near-table-")), "table.json");
      writeFileSync(file, JSON.stringify({ address: table.key.toBase58() }));
      const reading = (account: AddressLookupTableAccount) =>
        ({ getAddressLookupTable: async () => ({ value: account }) }) as unknown as Connection;
      const { lookupTable: _, ...noTable } = routeOptions;
      const reused = new NearRoute({ connection: reading(table), ...noTable, lookupTableFile: file });
      assert.equal((await reused.ensureLookupTable()).key.toBase58(), table.key.toBase58(), "no new table, no rent");

      // Missing the fee account: a stale table, so it makes a new one (here, its first chain call fails).
      const stale = new AddressLookupTableAccount({ key: table.key, state: { ...table.state, addresses: table.state.addresses.slice(0, -1) } });
      const making = new NearRoute({
        connection: { ...reading(stale), getSlot: async () => { throw new Error("creating a table"); } } as unknown as Connection,
        ...noTable,
        lookupTableFile: file,
      });
      try {
        await making.ensureLookupTable();
        assert.fail("reused a table missing an account");
      } catch (err) {
        assert.match((err as Error).message, /creating a table/);
      }
    });

    it("signs, simulates and sends only after the checks", async () => {
      const sent: VersionedTransaction[] = [];
      const waitedUntil: number[] = [];
      const connection = {
        simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
        getLatestBlockhash: async () => ({ blockhash: "relayer-hash", lastValidBlockHeight: 400 }),
        sendTransaction: async (transaction: VersionedTransaction) => {
          sent.push(transaction);
          return "signature-shield";
        },
        confirmTransaction: async (strategy: { lastValidBlockHeight: number }) => {
          waitedUntil.push(strategy.lastValidBlockHeight);
          return { value: { err: null } };
        },
      } as unknown as Connection;
      const live = new NearRoute({ connection, ...routeOptions });
      const transaction = shield();
      transaction.sign([stealth]);
      const body = { transaction: Buffer.from(transaction.serialize()).toString("base64"), lastValidBlockHeight: 100 };
      assert.equal(await live.shield(body), "signature-shield");
      assert.isFalse(sent[0].signatures.some((signature) => signature.every((byte) => byte === 0)));
      // A client claiming its blockhash lives forever is waited on only as long as the relayer's own.
      await live.shield({ ...body, lastValidBlockHeight: Number.MAX_SAFE_INTEGER });
      assert.deepEqual(waitedUntil, [100, 400]);

      // Unsigned by the stealth wallet: refused before anything is sent.
      const unsigned = Buffer.from(shield().serialize()).toString("base64");
      try {
        await live.shield({ transaction: unsigned, lastValidBlockHeight: 100 });
        assert.fail("an unsigned shield was sent");
      } catch (err) {
        assert.match((err as Error).message, /signature doesn't verify/);
      }
      assert.lengthOf(sent, 2, "only the two signed shields");
    });

    it("asks 1Click for exactly a common size plus the shield fee", async () => {
      const requests: { url: string; body: any; headers: any }[] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        requests.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
        return new Response(JSON.stringify(fixture), { status: 200 });
      }) as unknown as typeof fetch;
      const quoting = new NearRoute({ connection: {} as Connection, ...routeOptions, fetch: fetchImpl, apiKey: "k" });
      const recipient = stealth.publicKey.toBase58();
      await quoting.quote({ sizeZat: TENTH.toString(), recipient, refundTo: fixture.quoteRequest.refundTo });
      const asked = requests[0].body;
      assert.equal(asked.swapType, "EXACT_OUTPUT");
      assert.equal(asked.amount, (TENTH + quoting.shieldFeeZat).toString());
      assert.equal(asked.originAsset, ONE_CLICK_ZEC_ON_ZCASH);
      assert.equal(asked.destinationAsset, ONE_CLICK_ZEC_ON_SOLANA);
      assert.equal(asked.recipient, recipient);
      assert.equal(requests[0].headers.Authorization, "Bearer k");

      for (const bad of [
        { sizeZat: "12345", recipient, refundTo: fixture.quoteRequest.refundTo },
        { sizeZat: TENTH.toString(), recipient: "not-an-address", refundTo: fixture.quoteRequest.refundTo },
        { sizeZat: TENTH.toString(), recipient, refundTo: "zs1sapling" },
      ]) {
        try {
          await quoting.quote(bad);
          assert.fail(`quoted ${JSON.stringify(bad)}`);
        } catch (err) {
          assert.equal((err as { status?: number }).status, 400);
        }
      }
      assert.lengthOf(requests, 1);
    });

    it("shields the largest common size that fits after the fee", () => {
      const fee = BigInt(near.shieldFeeZat);
      assert.equal(shieldSizeFor(TENTH + fee, near), TENTH);
      assert.equal(shieldSizeFor(5n * TENTH + fee + 7n, near), 5n * TENTH);
      assert.equal(shieldSizeFor(TENTH, near), TENTH / 2n, "0.1 can't pay 0.1 plus the fee, but pays 0.05");
      assert.isNull(shieldSizeFor(TENTH / 10n, near), "nothing fits below the smallest size plus the fee");
    });
  });

  describe("the app's deposit card", () => {
    const near = { payer: "p", feeAccount: "f", shieldFeeZat: "20000", sizesZat: [TENTH.toString(), (5n * TENTH).toString()], lookupTable: null };
    const sessionPaying = (destination: string) => ({
      stealthWallets: async (indices: number[], purpose?: string) => {
        assert.equal(purpose, "inbound");
        return indices.map((index) => ({ index, destination, ephemeralPubkeyHex: "" }));
      },
    });
    const relayerAnswering = (response: OneClickQuoteResponse, asked: unknown[] = []) => ({
      nearQuote: async (request: unknown) => (asked.push(request), response),
    });

    it("shows a deposit address only for a signed quote into its own inbound wallet", async () => {
      const asked: any[] = [];
      const quote = await requestInboundQuote({
        session: sessionPaying(fixture.quoteRequest.recipient),
        relayer: relayerAnswering(fixture, asked),
        near,
        index: 3,
        sizeZat: TENTH,
        refundTo: ` ${fixture.quoteRequest.refundTo}\n`,
      });
      assert.deepEqual(asked[0], { sizeZat: TENTH.toString(), recipient: fixture.quoteRequest.recipient, refundTo: fixture.quoteRequest.refundTo });
      assert.equal(quote.index, 3);
      assert.equal(quote.depositAddress, fixture.quote.depositAddress);
      assert.equal(quote.amountInZat, BigInt(fixture.quote.amountIn));
      assert.equal(quote.timeEstimate, 452);
    });

    it("refuses a genuine quote paying a wallet other than the one asked for", async () => {
      const elsewhere = Keypair.generate().publicKey.toBase58();
      try {
        await requestInboundQuote({
          session: sessionPaying(elsewhere),
          relayer: relayerAnswering(fixture),
          near,
          index: 0,
          sizeZat: TENTH,
          refundTo: fixture.quoteRequest.refundTo,
        });
        assert.fail("showed a quote paying someone else");
      } catch (err) {
        assert.match((err as Error).message, /pays someone else/);
      }
    });

    it("asks only for a common size", async () => {
      try {
        await requestInboundQuote({
          session: sessionPaying(fixture.quoteRequest.recipient),
          relayer: relayerAnswering(fixture),
          near,
          index: 0,
          sizeZat: 12_345n,
          refundTo: fixture.quoteRequest.refundTo,
        });
        assert.fail("quoted an odd size");
      } catch (err) {
        assert.match((err as Error).message, /common note sizes/);
      }
    });

    it("takes a unified mainnet address for refunds", () => {
      assert.isNull(refundAddressProblem(fixture.quoteRequest.refundTo));
      assert.match(refundAddressProblem("")!, /refund/);
      assert.match(refundAddressProblem("t1Z7FrY3xXNE77z8e1J8PQw9AyNtt3LYwcQ")!, /lower-case|unified/);
      assert.match(refundAddressProblem("zs1" + "q".repeat(70))!, /u1/);
      assert.match(refundAddressProblem("utest1" + "q".repeat(70))!, /u1/);
      assert.isNull(refundAddressProblem("uregtest1" + "q".repeat(70), ["u1", "uregtest1"]));
    });

    it("pays an exit only to a unified address on this build's network", () => {
      assert.isNull(zcashAddressProblem(fixture.quoteRequest.refundTo));
      assert.match(zcashAddressProblem("utest1" + "q".repeat(70))!, /another Zcash network/);
      assert.match(zcashAddressProblem("t1Z7FrY3xXNE77z8e1J8PQw9AyNtt3LYwcQ")!, /lower-case|unified/);
      assert.isNull(zcashAddressProblem("uregtest1" + "q".repeat(70), ["u1", "utest1", "uregtest1"]));
    });

    it("words every 1Click status, and marks the ends", () => {
      for (const status of ["PENDING_DEPOSIT", "KNOWN_DEPOSIT_TX", "PROCESSING"] as const) assert.isFalse(inboundStatus(status).done);
      assert.deepInclude(inboundStatus("SUCCESS"), { done: true, failed: false });
      for (const status of ["INCOMPLETE_DEPOSIT", "REFUNDED", "FAILED"] as const) assert.deepInclude(inboundStatus(status), { done: true, failed: true });
    });

    it("builds a memo-less payment request to a transparent deposit address", () => {
      assert.equal(
        paymentRequestUri({ address: "t1Z7FrY3xXNE77z8e1J8PQw9AyNtt3LYwcQ", amountZat: 10_053_351n }),
        "zcash:t1Z7FrY3xXNE77z8e1J8PQw9AyNtt3LYwcQ?amount=0.10053351"
      );
      assert.throws(() => paymentRequestUri({ address: "t1Z7FrY3xXNE77z8e1J8PQw9AyNtt3LYwcQ", amountZat: 1n, memoText: "x" }), /memo/);
      assert.throws(() => paymentRequestUri({ address: "u1ABC", amountZat: 1n }), /lower-case/);
    });
  });

  describe("the way out", () => {
    const relayerKey = Keypair.generate();
    const stealth = Keypair.generate();
    const depositAddress = new PublicKey(exitFixture.quote.depositAddress!);
    const blockhash = Keypair.generate().publicKey.toBase58();
    const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const USDC_ON_SOLANA = ONE_CLICK_ON_SOLANA[USDC_MINT.toBase58()].assetId;
    const usdcExpected = {
      originAsset: USDC_ON_SOLANA,
      recipient: usdcFixture.quoteRequest.recipient,
      refundTo: usdcFixture.quoteRequest.refundTo,
      amountIn: 10_000_000n,
    };

    it("checks a real exit quote: signed, and the one asked for", () => {
      assert.isNull(oneClickExitQuoteProblem(exitFixture, exitExpected));
      assert.equal(oneClickExitQuoteProblem(exitFixture, { ...exitExpected, recipient: "u1someoneelse" }), "the quote pays someone else");
      assert.equal(
        oneClickExitQuoteProblem(exitFixture, { ...exitExpected, refundTo: Keypair.generate().publicKey.toBase58() }),
        "the quote refunds to an address you didn't give"
      );
      assert.equal(oneClickExitQuoteProblem(exitFixture, { ...exitExpected, amountIn: TENTH + 1n }), "the quote doesn't take exactly the amount asked for");
      // ZEC quoted, USDC being sent: refused.
      assert.equal(oneClickExitQuoteProblem(exitFixture, { ...exitExpected, originAsset: USDC_ON_SOLANA }), "the quote doesn't take the token you're sending");
      // An inbound quote isn't an exit.
      assert.equal(
        oneClickExitQuoteProblem(fixture, { ...exitExpected, recipient: fixture.quoteRequest.recipient }),
        "the quote doesn't take the token you're sending"
      );
      const moved = { ...exitFixture, quote: { ...exitFixture.quote, depositAddress: Keypair.generate().publicKey.toBase58() } };
      assert.equal(oneClickExitQuoteProblem(moved, exitExpected), "the quote isn't signed by 1Click");
    });

    it("checks a real USDC → ZEC quote by its signed dollar values", () => {
      assert.isNull(oneClickExitQuoteProblem(usdcFixture, usdcExpected));
      const seed = Uint8Array.from(Buffer.alloc(32, 7));
      const key = `ed25519:${bs58.encode(ed25519.getPublicKey(seed))}`;
      const resign = (quote: OneClickQuoteResponse["quote"]) => {
        const unsigned = { ...usdcFixture, quote };
        return { ...unsigned, signature: `ed25519:${bs58.encode(ed25519.sign(oneClickSignedMessage(unsigned), seed))}` };
      };
      assert.isNull(oneClickExitQuoteProblem(resign(usdcFixture.quote), usdcExpected, key));
      const cut = resign({ ...usdcFixture.quote, minAmountOut: "550000", amountOut: "560000", amountOutUsd: "7.541" });
      assert.match(oneClickExitQuoteProblem(cut, usdcExpected, key)!, /more than fees explain/);
      const unpriced = resign({ ...usdcFixture.quote, amountInUsd: "0" });
      assert.equal(oneClickExitQuoteProblem(unpriced, usdcExpected, key), "the quote doesn't price what it swaps");
    });

    it("refuses to pay a deposit address the relayer slipped in", async () => {
      const asked: unknown[] = [];
      const quote = await requestExitQuote({
        relayer: { nearExitQuote: async (request) => (asked.push(request), exitFixture) },
        mint: zecMint.toBase58(),
        amount: TENTH,
        recipient: ` ${exitFixture.quoteRequest.recipient}`,
        refundTo: exitFixture.quoteRequest.refundTo,
      });
      assert.deepEqual(asked[0], {
        mint: zecMint.toBase58(),
        amount: TENTH.toString(),
        recipient: exitFixture.quoteRequest.recipient,
        refundTo: exitFixture.quoteRequest.refundTo,
      });
      assert.equal(quote.depositAddress, exitFixture.quote.depositAddress);
      assert.equal(quote.amountOutZat, 9_968_000n);
      try {
        await requestExitQuote({
          relayer: { nearExitQuote: async () => exitFixture },
          mint: zecMint.toBase58(),
          amount: TENTH,
          recipient: exitFixture.quoteRequest.recipient,
          refundTo: stealth.publicKey.toBase58(),
        });
        assert.fail("paid a quote refunding elsewhere");
      } catch (err) {
        assert.match((err as Error).message, /Not paying this deposit address: the quote refunds/);
      }
    });

    it("builds an exit the stealth wallet pays for and signs alone", () => {
      const zecExit = nearExitTransaction({ mint: zecMint, decimals: 8, wallet: stealth.publicKey, depositAddress, amount: TENTH, blockhash, lastValidBlockHeight: 1 });
      const message = zecExit.compileMessage();
      assert.isTrue(zecExit.feePayer!.equals(stealth.publicKey));
      assert.equal(message.header.numRequiredSignatures, 1, "nobody else signs");
      assert.lengthOf(zecExit.instructions, 3);
      const sent = decodeTransferCheckedInstruction(zecExit.instructions[1]);
      assert.isTrue(sent.keys.destination.pubkey.equals(getAssociatedTokenAddressSync(zecMint, depositAddress, true)));
      assert.equal(sent.data.amount, TENTH);
      assert.isTrue(zecExit.instructions[2].programId.equals(TOKEN_PROGRAM_ID), "the emptied account is closed, its rent back to the wallet");

      const solExit = nearExitTransaction({ mint: NATIVE_MINT, decimals: 9, wallet: stealth.publicKey, depositAddress, amount: 5n * 10n ** 8n, blockhash, lastValidBlockHeight: 1 });
      assert.lengthOf(solExit.instructions, 2);
      assert.isTrue(solExit.instructions[1].programId.equals(SystemProgram.programId), "SOL goes over native, unwrapped");
      assert.equal(exitLamportsNeeded(NATIVE_MINT), 10_000n);
      assert.isAbove(Number(exitLamportsNeeded(zecMint)), 2_000_000);
    });

    it("asks 1Click for exactly what the wallet sends, of the token it holds, to a unified address only", async () => {
      const requests: any[] = [];
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(exitFixture), { status: 200 });
      }) as unknown as typeof fetch;
      const quoting = new NearRoute({ connection: {} as Connection, wallet: relayerKey, programId, zecMint, zecAssetId: ZEC_ASSET.assetId, idl, fetch: fetchImpl });
      assert.isTrue(quoting.info().exits);
      const refundTo = stealth.publicKey.toBase58();
      const recipient = exitFixture.quoteRequest.recipient;
      await quoting.exitQuote({ mint: zecMint.toBase58(), amount: TENTH.toString(), recipient, refundTo });
      assert.deepInclude(requests[0], { swapType: "EXACT_INPUT", amount: TENTH.toString(), originAsset: ONE_CLICK_ZEC_ON_SOLANA, destinationAsset: ONE_CLICK_ZEC_ON_ZCASH, refundTo });
      await quoting.exitQuote({ mint: USDC_MINT.toBase58(), amount: "10000000", recipient, refundTo });
      assert.equal(requests[1].originAsset, USDC_ON_SOLANA);
      for (const bad of [
        { mint: Keypair.generate().publicKey.toBase58(), amount: TENTH.toString(), recipient, refundTo },
        { mint: zecMint.toBase58(), amount: "0", recipient, refundTo },
        { mint: zecMint.toBase58(), amount: TENTH.toString(), recipient: "t1Z7FrY3xXNE77z8e1J8PQw9AyNtt3LYwcQ", refundTo },
        { mint: zecMint.toBase58(), amount: TENTH.toString(), recipient: "zs1" + "q".repeat(70), refundTo },
        { mint: zecMint.toBase58(), amount: TENTH.toString(), recipient, refundTo: "nope" },
      ]) {
        try {
          await quoting.exitQuote(bad);
          assert.fail(`quoted ${JSON.stringify(bad)}`);
        } catch (err) {
          assert.equal((err as { status?: number }).status, 400);
        }
      }
      assert.lengthOf(requests, 2);
    });

    it("words every exit status, a refund going back to the stealth wallet", () => {
      assert.deepInclude(exitStatus("SUCCESS"), { done: true, failed: false });
      assert.match(exitStatus("REFUNDED").text, /stealth wallet/);
      assert.isFalse(exitStatus("PROCESSING").done);
    });
  });

  describe("the playground's fake 1Click", () => {
    const fake = new FakeOneClick({ connection: {} as Connection, treasury: Keypair.generate(), zecMint, stepMs: 10 });
    const recipient = Keypair.generate().publicKey.toBase58();
    const refundTo = fixture.quoteRequest.refundTo;
    const refundToUa = refundTo;
    const ask = () =>
      fake.quote(zecInQuoteRequest({ amountOut: TENTH + 20_000n, recipient, refundTo, deadline: new Date(Date.now() + 3_600_000) }));

    it("signs quotes the app accepts under its key, and only its key", async () => {
      const response = await ask();
      const expected = { recipient, refundTo, amountOut: TENTH + 20_000n, maxAmountIn: maxAmountInFor(TENTH + 20_000n) };
      assert.isNull(oneClickQuoteProblem(response, expected, fake.managerPubkey));
      assert.equal(oneClickQuoteProblem(response, expected), "the quote isn't signed by 1Click");
      assert.match(response.quote.depositAddress!, /^t1[1-9A-HJ-NP-Za-km-z]{33}$/);

      const near = { payer: "p", feeAccount: "f", shieldFeeZat: "20000", sizesZat: [TENTH.toString()], lookupTable: null };
      const quote = await requestInboundQuote({
        session: { stealthWallets: async (indices) => indices.map(() => ({ destination: recipient })) },
        relayer: { nearQuote: async () => response },
        near,
        index: 0,
        sizeZat: TENTH,
        refundTo,
        managerPubkey: fake.managerPubkey,
      });
      assert.equal(quote.depositAddress, response.quote.depositAddress);
    });

    it("signs exit quotes, ZEC and swaps alike, the app accepts under its key", async () => {
      const refundTo = Keypair.generate().publicKey.toBase58();
      const deadline = new Date(Date.now() + 3_600_000);
      const response = await fake.quote(zecOutQuoteRequest({ amountIn: TENTH, recipient: refundToUa, refundTo, deadline }));
      assert.isNull(oneClickExitQuoteProblem(response, { recipient: refundToUa, refundTo, amountIn: TENTH }, fake.managerPubkey));
      for (const [mint, amountIn] of [["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 10_000_000n], ["So11111111111111111111111111111111111111112", 10n ** 9n]] as const) {
        const originAsset = ONE_CLICK_ON_SOLANA[mint].assetId;
        const swap = await fake.quote(zecOutQuoteRequest({ originAsset, amountIn, recipient: refundToUa, refundTo, deadline }));
        assert.isNull(oneClickExitQuoteProblem(swap, { originAsset, recipient: refundToUa, refundTo, amountIn }, fake.managerPubkey), mint);
      }
      assert.doesNotThrow(() => new PublicKey(response.quote.depositAddress!));
      await rejects(fake.pay(response.quote.depositAddress!), /paid on Solana itself/);
    });

    it("refunds a short send", async () => {
      const address = (await ask()).quote.depositAddress!;
      assert.equal((await fake.status(address)).status, "PENDING_DEPOSIT");
      assert.equal((await fake.pay(address, 1_000n)).status, "INCOMPLETE_DEPOSIT");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal((await fake.status(address)).status, "REFUNDED");
      await rejects(fake.pay(address), /already REFUNDED/);
      try {
        await fake.status("t1nothing");
        assert.fail("found a deposit address it never quoted");
      } catch (err) {
        assert.match((err as Error).message, /not found/);
      }
    });
  });

  describe("the testnet stand-in's real Zcash side", () => {
    const DEPOSIT = "tmEkkYaKYGJJeJUusXaVAMMigd4TvaXUKaw";
    const FLOAT = "utest1float";
    const refundTo = fixture.quoteRequest.refundTo;
    const recipient = Keypair.generate().publicKey.toBase58();

    function standIn(statePath?: string) {
      const sends: { from: string; to: string; amountZat: bigint; policy?: string }[] = [];
      let refusals = 0;
      let unspent: { address: string; valueZat: number; confirmations: number }[] = [];
      const wallet = {
        call: async (method: string, params: unknown[]) => {
          if (method === "z_listaccounts") return [{ account_uuid: "acct", addresses: [{ diversifier_index: 1 }, { diversifier_index: 4 }] }];
          if (method === "z_getaddressforaccount") {
            assert.deepEqual(params, ["acct", ["p2pkh", "orchard"], 5]);
            return { address: "utest1fresh" };
          }
          throw new Error(`unexpected ${method}`);
        },
        listUnifiedReceivers: async () => ({ p2pkh: DEPOSIT, orchard: "utest1o" }),
        payoutAddressProblem: async (address: string) => (address.startsWith("u") ? null : "not a valid Zcash address"),
        listUnspent: async () => unspent,
        sendMany: async (from: string, payments: { address: string; amountZat: bigint }[], policy?: string) => {
          if (refusals > 0) {
            refusals--;
            throw new Error("Failed to propose transaction: Insufficient balance (have 0, need 1 including fee)");
          }
          sends.push({ from, to: payments[0].address, amountZat: payments[0].amountZat, policy });
          return `op${sends.length}`;
        },
        waitForOperation: async (operation: string) => {
          if (lost.has(operation)) throw new Error(`Zallet operation ${operation} not found`);
          return [`tx-${operation}`];
        },
      };
      const lost = new Set<string>();
      const paidOut: bigint[] = [];
      // A new instance on the same Zallet and state file: the playground restarted.
      const start = () => {
        const fake = new FakeOneClick({
          connection: {} as Connection,
          treasury: Keypair.generate(),
          zecMint,
          zcash: { wallet: wallet as any, accountUuid: "acct", floatAddress: FLOAT, minConfirmations: 3 },
          statePath,
        });
        (fake as any).payOut = async (_to: PublicKey, amount: bigint) => (paidOut.push(amount), "sig");
        return fake;
      };
      const setUnspent = (outputs: typeof unspent) => (unspent = outputs);
      const refuse = (times: number) => (refusals = times);
      return { fake: start(), restart: start, sends, paidOut, setUnspent, refuse, lost };
    }
    const ask = (fake: FakeOneClick) =>
      fake.quote(zecInQuoteRequest({ amountOut: TENTH, recipient, refundTo, deadline: new Date(Date.now() + 3_600_000) }));

    it("quotes a fresh transparent receiver, and refuses an address it can't pay", async () => {
      const { fake } = standIn();
      assert.equal((await ask(fake)).quote.depositAddress, DEPOSIT);
      await rejects(
        fake.quote(zecInQuoteRequest({ amountOut: TENTH, recipient, refundTo: "t1nope", deadline: new Date(Date.now() + 3_600_000) })),
        /refundTo is not valid/
      );
    });

    it("pays out once confirmed — once, however often it is asked — and sweeps into the float", async () => {
      const { fake, sends, paidOut, setUnspent } = standIn();
      const { quote } = await ask(fake);
      setUnspent([{ address: DEPOSIT, valueZat: Number(quote.amountIn), confirmations: 1 }]);
      assert.equal((await fake.status(DEPOSIT)).status, "KNOWN_DEPOSIT_TX");
      assert.deepEqual(paidOut, []);
      setUnspent([{ address: DEPOSIT, valueZat: Number(quote.amountIn), confirmations: 3 }]);
      const [first, second] = await Promise.all([fake.status(DEPOSIT), fake.status(DEPOSIT)]);
      assert.equal(first.status, "SUCCESS");
      assert.equal(second.status, "SUCCESS");
      assert.deepEqual(paidOut, [TENTH]);
      assert.equal((await fake.status(DEPOSIT)).status, "SUCCESS");
      assert.deepEqual(paidOut, [TENTH]);
      assert.deepEqual(sends, [{ from: DEPOSIT, to: FLOAT, amountZat: BigInt(quote.amountIn) - 15_000n, policy: "AllowRevealedSenders" }]);
    });

    it("refunds a short deposit shielded, less the refund fee", async () => {
      const { fake, sends, paidOut, setUnspent } = standIn();
      await ask(fake);
      setUnspent([{ address: DEPOSIT, valueZat: 5_000_000, confirmations: 3 }]);
      assert.equal((await fake.status(DEPOSIT)).status, "REFUNDED");
      assert.deepEqual(paidOut, []);
      assert.deepEqual(sends, [{ from: DEPOSIT, to: refundTo, amountZat: 5_000_000n - 32_000n, policy: "AllowRevealedSenders" }]);
    });

    it("retries a refund Zallet refuses at first — Zallet lists a transparent output before it will spend it", async () => {
      const { fake, sends, setUnspent, refuse } = standIn();
      await ask(fake);
      setUnspent([{ address: DEPOSIT, valueZat: 5_000_000, confirmations: 3 }]);
      refuse(1);
      assert.equal((await fake.status(DEPOSIT)).status, "INCOMPLETE_DEPOSIT");
      // Not again until the gap has passed.
      assert.equal((await fake.status(DEPOSIT)).status, "INCOMPLETE_DEPOSIT");
      assert.deepEqual(sends, []);
      (fake as any).deposits.get(DEPOSIT).retryAt = 0;
      assert.equal((await fake.status(DEPOSIT)).status, "REFUNDED");
      assert.equal(sends.length, 1);
    });

    it("pays an exit in TAZ from the float", async () => {
      const { fake, sends } = standIn();
      const refundTo = Keypair.generate().publicKey.toBase58();
      const response = await fake.quote(zecOutQuoteRequest({ amountIn: TENTH, recipient: "utest1payout", refundTo, deadline: new Date(Date.now() + 3_600_000) }));
      const deposit = (fake as any).deposits.get(response.quote.depositAddress);
      // The whole amount, arrived in the deposit address's token account.
      const data = Buffer.alloc(AccountLayout.span);
      AccountLayout.encode(
        {
          mint: zecMint,
          owner: new PublicKey(response.quote.depositAddress!),
          amount: TENTH,
          delegateOption: 0,
          delegate: PublicKey.default,
          state: 1,
          isNativeOption: 0,
          isNative: 0n,
          delegatedAmount: 0n,
          closeAuthorityOption: 0,
          closeAuthority: PublicKey.default,
        },
        data
      );
      (fake as any).options.connection = {
        getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID, data, lamports: 2_039_280, executable: false }),
      };
      assert.equal((await fake.status(response.quote.depositAddress!)).status, "SUCCESS");
      assert.equal(deposit.status, "SUCCESS");
      assert.deepEqual(sends, [{ from: FLOAT, to: "utest1payout", amountZat: BigInt(response.quote.amountOut), policy: undefined }]);
    });

    describe("across restarts", () => {
      const statePath = () => path.join(mkdtempSync(path.join(os.tmpdir(), "stand-in-")), "state.json");
      const deposit = (fake: FakeOneClick, address = DEPOSIT) => (fake as any).deposits.get(address);

      it("picks its deposits and signing key up again, and pays out what arrived while it was down", async () => {
        const file = statePath();
        const { fake, restart, sends, paidOut, setUnspent } = standIn(file);
        const { quote } = await ask(fake);
        assert.equal(statSync(file).mode & 0o777, 0o600, "exit keys and the signing key are the owner's alone");
        // Down; the tester's TAZ lands and confirms.
        setUnspent([{ address: DEPOSIT, valueZat: Number(quote.amountIn), confirmations: 3 }]);
        const after = restart();
        assert.equal(after.managerPubkey, fake.managerPubkey, "quotes signed before the restart still verify");
        assert.equal((await after.status(DEPOSIT)).status, "SUCCESS");
        assert.deepEqual(paidOut, [TENTH]);
        assert.equal(sends.length, 1, "and swept into the float");
      });

      it("pays again a Solana payout caught mid-way: the restart took the old chain with it", async () => {
        const file = statePath();
        const { fake, restart, paidOut, setUnspent } = standIn(file);
        const { quote } = await ask(fake);
        deposit(fake).status = "PROCESSING";
        (fake as any).save();
        setUnspent([{ address: DEPOSIT, valueZat: Number(quote.amountIn), confirmations: 3 }]);
        assert.equal((await restart().status(DEPOSIT)).status, "SUCCESS");
        assert.deepEqual(paidOut, [TENTH]);
      });

      it("moves a deposit on from its timer, with nobody asking for its status", async () => {
        const { fake, paidOut, setUnspent } = standIn(statePath());
        const { quote } = await ask(fake);
        setUnspent([{ address: DEPOSIT, valueZat: Number(quote.amountIn), confirmations: 3 }]);
        await (fake as any).tick();
        assert.equal(deposit(fake).status, "SUCCESS");
        assert.deepEqual(paidOut, [TENTH]);
      });

      it("never sends a refund twice when its outcome is unknown, across a restart, nor gives up on it", async () => {
        const file = statePath();
        const { fake, restart, sends, setUnspent, lost } = standIn(file);
        await ask(fake);
        setUnspent([{ address: DEPOSIT, valueZat: 5_000_000, confirmations: 3 }]);
        lost.add("op1");
        assert.equal((await fake.status(DEPOSIT)).status, "INCOMPLETE_DEPOSIT");
        assert.equal(sends.length, 1);
        // The send spent the output, so the address shows nothing now.
        setUnspent([]);
        const after = restart();
        deposit(after).failingSince = 0;
        assert.equal((await after.status(DEPOSIT)).status, "INCOMPLETE_DEPOSIT", "not FAILED: the refund may have gone out");
        assert.equal(sends.length, 1);
        lost.delete("op1");
        deposit(after).retryAt = 0;
        assert.equal((await after.status(DEPOSIT)).status, "REFUNDED");
        assert.equal(sends.length, 1);
      });

      it("never pays an exit twice, or refunds it on Solana as well, when the payout's outcome is unknown", async () => {
        const file = statePath();
        const { fake, restart, sends, lost } = standIn(file);
        const solanaRefund = Keypair.generate().publicKey.toBase58();
        const { quote } = await fake.quote(zecOutQuoteRequest({ amountIn: TENTH, recipient: "utest1payout", refundTo: solanaRefund, deadline: new Date(Date.now() + 3_600_000) }));
        // The whole amount was seen on the old chain.
        deposit(fake, quote.depositAddress).received = TENTH.toString();
        lost.add("op1");
        assert.equal((await fake.status(quote.depositAddress!)).status, "PROCESSING");
        const after = restart();
        Object.assign(deposit(after, quote.depositAddress), { failingSince: 0, retryAt: 0 });
        assert.equal((await after.status(quote.depositAddress!)).status, "PROCESSING", "past the payout's retry time, still not refunded");
        assert.equal(sends.length, 1);
        lost.delete("op1");
        deposit(after, quote.depositAddress).retryAt = 0;
        assert.equal((await after.status(quote.depositAddress!)).status, "SUCCESS");
        assert.equal(sends.length, 1);
      });
    });
  });

  describe("the open deposit, kept for the tab", () => {
    const memory = () => {
      const items = new Map<string, string>();
      return {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
      };
    };
    const open = {
      index: 3,
      recipient: "Recipient111",
      sizeZat: TENTH,
      depositAddress: "tmDeposit",
      amountInZat: 10_053_340n,
      deadline: new Date(Date.now() + 3_600_000).toISOString(),
      timeEstimate: 30,
    };

    it("comes back as it was, for the wallet it belongs to only", () => {
      const storage = memory();
      rememberInboundQuote("alice", open, storage);
      assert.deepEqual(rememberedInboundQuote("alice", Date.now(), storage), open);
      assert.isNull(rememberedInboundQuote("bob", Date.now(), storage));
    });

    it("is gone once past its deadline, or put away", () => {
      const storage = memory();
      rememberInboundQuote("alice", open, storage);
      assert.isNull(rememberedInboundQuote("alice", Date.parse(open.deadline) + 1, storage));
      rememberInboundQuote("alice", null, storage);
      assert.isNull(rememberedInboundQuote("alice", Date.now(), storage));
    });

    it("never throws when the browser keeps nothing", () => {
      const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined };
      rememberInboundQuote("alice", open, broken);
      assert.isNull(rememberedInboundQuote("alice", Date.now(), broken));
    });
  });

  describe("a sent exit, kept for the tab", () => {
    const memory = () => {
      const items = new Map<string, string>();
      return {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
      };
    };
    const sent = {
      owner: "alice",
      assetId: 1,
      walletIndex: 7,
      depositAddress: "Deposit111",
      amountIn: 9_970_000n,
      amountOutZat: 9_940_000n,
      signature: "Sig111",
      sentAt: Date.now(),
    };

    it("comes back for its wallet and asset only, until forgotten", () => {
      const storage = memory();
      rememberExit(sent, storage);
      rememberExit({ ...sent, depositAddress: "Deposit222", assetId: 2 }, storage);
      assert.deepEqual(rememberedExits("alice", 1, Date.now(), storage), [sent]);
      assert.deepEqual(rememberedExits("bob", 1, Date.now(), storage), []);
      forgetExit("Deposit111", storage);
      assert.deepEqual(rememberedExits("alice", 1, Date.now(), storage), []);
      assert.lengthOf(rememberedExits("alice", 2, Date.now(), storage), 1);
    });

    it("is kept once per deposit address, and dropped after a day", () => {
      const storage = memory();
      rememberExit(sent, storage);
      rememberExit(sent, storage);
      assert.lengthOf(rememberedExits("alice", 1, Date.now(), storage), 1);
      assert.deepEqual(rememberedExits("alice", 1, sent.sentAt + 25 * 3_600_000, storage), []);
    });

    it("never throws when the browser keeps nothing", () => {
      const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
      rememberExit(sent, broken);
      forgetExit("Deposit111", broken);
      assert.deepEqual(rememberedExits("alice", 1, Date.now(), broken), []);
    });
  });

  describe("relayer HTTP routes", () => {
    const servers: http.Server[] = [];
    after(async () => {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    });
    async function serve(server: http.Server): Promise<string> {
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    const api = {
      info: () => ({ programId: "program", relayer: "relayer", submission: null, fees: [] }),
      joinSplit: async () => "s",
      vaultOp: async () => "s",
    };
    const post = (url: string, body: unknown) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    it("answers 404 on the NEAR routes when the relayer doesn't run them", async () => {
      const url = await serve(createAnonymousRelayerServer(api));
      assert.equal((await post(`${url}/v1/near/quote`, {})).status, 404);
      assert.notProperty(await (await fetch(`${url}/v1/info`)).json(), "near");
    });

    it("routes quote, status, shield and the exit quote to the NEAR route", async () => {
      const calls: string[] = [];
      const near = {
        info: () => ({ payer: "p", feeAccount: "f", shieldFeeZat: "20000", sizesZat: ["10000000"], lookupTable: null }),
        quote: async () => (calls.push("quote"), fixture),
        status: async () => (calls.push("status"), { status: "PENDING_DEPOSIT" as const }),
        shield: async () => (calls.push("shield"), "signature-shield"),
        exitQuote: async () => (calls.push("exit-quote"), exitFixture),
      };
      const url = await serve(createAnonymousRelayerServer(api, { near }));
      assert.equal((await (await fetch(`${url}/v1/info`)).json()).near.shieldFeeZat, "20000");
      assert.equal((await (await post(`${url}/v1/near/quote`, {})).json()).signature, fixture.signature);
      assert.equal((await (await post(`${url}/v1/near/status`, {})).json()).status, "PENDING_DEPOSIT");
      assert.equal((await (await post(`${url}/v1/near/shield`, {})).json()).signature, "signature-shield");
      assert.equal((await (await post(`${url}/v1/near/exit-quote`, {})).json()).signature, exitFixture.signature);
      assert.equal((await post(`${url}/v1/near/exit`, {})).status, 404, "exits are paid by the wallets, not the relayer");
      assert.deepEqual(calls, ["quote", "status", "shield", "exit-quote"]);
    });
  });
});
