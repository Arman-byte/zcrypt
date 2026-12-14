// The relayer's half of the ways in and out through NEAR Intents (scripts/one_click.ts).

import { SANCTIONED_MESSAGE, isSanctionedSolana, isSanctionedZcash } from "./sanctions";
import { existsSync, readFileSync, writeFileSync } from "fs";
import * as path from "path";
import { ed25519 } from "@noble/curves/ed25519";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  decodeTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { commonSizeUnits } from "../scripts/common_sizes";
import {
  ONE_CLICK_BASE_URL,
  ONE_CLICK_ON_SOLANA,
  OneClickQuoteResponse,
  OneClickStatus,
  zecInQuoteRequest,
  zecOutQuoteRequest,
} from "../scripts/one_click";
import { eventAuthorityPda, poolAssetTreePda, poolAssetVaultPda, splPoolAssetPda } from "../scripts/join_split";
import { RelayerError } from "./relayer";

export const DEFAULT_SHIELD_FEE_ZAT = 20_000n;
/// The most an exit may move, in base units: a bound on junk, not a policy.
const MAX_EXIT_UNITS = 10n ** 15n;
/// The most compute a shield may ask for. A deposit measured ~250k.
const MAX_SHIELD_COMPUTE_UNITS = 1_000_000;
const QUOTE_DEADLINE_MS = 60 * 60 * 1000;
const ZEC_DECIMALS = 8;

type DepositAccount = "depositor" | "mint" | "depositorTokenAccount" | "payer";

export interface NearRouteInfo {
  /// Who pays for the shield; the app sets it as fee payer.
  payer: string;
  /// Where the shield fee goes: the relayer's ZEC token account.
  feeAccount: string;
  shieldFeeZat: string;
  /// The note sizes a deposit may be, in zatoshi.
  sizesZat: string[];
  /// The table a shield's fixed accounts are looked up in; null until the relayer has made it.
  lookupTable: string | null;
  /// Whether this relayer quotes the way out (`exitQuote`); absent from relayers that don't.
  exits?: boolean;
}

/// A shield as the relayer checks it: who pays, who signs, what it runs.
export interface DecodedShield {
  payerKey: PublicKey;
  signers: PublicKey[];
  recentBlockhash: string;
  instructions: TransactionInstruction[];
}

export function decodeShield(transaction: VersionedTransaction, table: AddressLookupTableAccount): DecodedShield | string {
  const message = transaction.message;
  if (message.version !== 0) return "a shield is a v0 transaction";
  const lookups = message.addressTableLookups;
  if (lookups.length > 1 || (lookups.length === 1 && !lookups[0].accountKey.equals(table.key))) {
    return "a shield looks accounts up in this relayer's table only";
  }
  let decompiled: TransactionMessage;
  try {
    decompiled = TransactionMessage.decompile(message, { addressLookupTableAccounts: [table] });
  } catch {
    return "the transaction's accounts don't resolve";
  }
  return {
    payerKey: decompiled.payerKey,
    signers: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures),
    recentBlockhash: decompiled.recentBlockhash,
    instructions: decompiled.instructions,
  };
}

/// Every required signature present and valid.
function signaturesVerify(transaction: VersionedTransaction): boolean {
  const message = transaction.message.serialize();
  const signers = transaction.message.staticAccountKeys.slice(0, transaction.message.header.numRequiredSignatures);
  return signers.every((signer, i) => {
    const signature = transaction.signatures[i];
    return signature !== undefined && !signature.every((byte) => byte === 0) && ed25519.verify(signature, message, signer.toBytes());
  });
}

export class NearRoute {
  private readonly depositDiscriminator: Buffer;
  /// Positions of the accounts the checks need, from the IDL.
  private readonly accountIndex: Record<DepositAccount, number>;
  private readonly sizes: bigint[];
  readonly feeAccount: PublicKey;

  constructor(
    private readonly options: {
      connection: Connection;
      wallet: Keypair;
      programId: PublicKey;
      zecMint: PublicKey;
      shieldFeeZat?: bigint;
      /// Sent to 1Click as a bearer token.
      apiKey?: string;
      oneClickUrl?: string;
      fetch?: typeof fetch;
      now?: () => number;
      /// The pool's ZEC asset: whose accounts go in the lookup table.
      zecAssetId: number;
      /// An existing table, instead of creating one (tests).
      lookupTable?: AddressLookupTableAccount;
      lookupTableFile?: string;
      idl?: { instructions: { name: string; discriminator: number[]; accounts: { name: string }[] }[] };
    }
  ) {
    const idl =
      options.idl ??
      JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "zcrypt.json"), "utf8"));
    const deposit = idl.instructions.find((instruction: { name: string }) => instruction.name === "pool_deposit_asset");
    if (!deposit) throw new Error("the IDL has no pool_deposit_asset");
    this.depositDiscriminator = Buffer.from(deposit.discriminator);
    const at = (name: string) => {
      const index = deposit.accounts.findIndex((account: { name: string }) => account.name === name);
      if (index < 0) throw new Error(`pool_deposit_asset has no ${name} account — rebuild the IDL`);
      return index;
    };
    this.accountIndex = {
      depositor: at("depositor"),
      mint: at("mint"),
      depositorTokenAccount: at("depositor_token_account"),
      payer: at("payer"),
    };
    this.sizes = commonSizeUnits("ZEC", ZEC_DECIMALS);
    this.feeAccount = getAssociatedTokenAddressSync(options.zecMint, options.wallet.publicKey);
    this.lookupTable = options.lookupTable;
  }

  get shieldFeeZat(): bigint {
    return this.options.shieldFeeZat ?? DEFAULT_SHIELD_FEE_ZAT;
  }


  info(): NearRouteInfo {
    return {
      payer: this.options.wallet.publicKey.toBase58(),
      feeAccount: this.feeAccount.toBase58(),
      shieldFeeZat: this.shieldFeeZat.toString(),
      sizesZat: this.sizes.map(String),
      lookupTable: this.lookupTable?.key.toBase58() ?? null,
      exits: true,
    };
  }

  /// Creates the relayer's ZEC account if it has none, so the first shield has somewhere to pay its fee.
  async ensureFeeAccount(): Promise<void> {
    const { connection, wallet, zecMint } = this.options;
    if (await connection.getAccountInfo(this.feeAccount, "confirmed")) return;
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const transaction = new Transaction({ feePayer: wallet.publicKey, blockhash, lastValidBlockHeight }).add(
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, this.feeAccount, wallet.publicKey, zecMint)
    );
    transaction.sign(wallet);
    const signature = await connection.sendRawTransaction(transaction.serialize());
    await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  }

  /// A 1Click quote delivering a common-size note plus the shield fee to the app's stealth wallet.
  async quote(body: { sizeZat?: unknown; recipient?: unknown; refundTo?: unknown }): Promise<OneClickQuoteResponse> {
    const size = typeof body.sizeZat === "string" && /^\d+$/.test(body.sizeZat) ? BigInt(body.sizeZat) : null;
    if (size === null || !this.sizes.includes(size)) throw new RelayerError(400, "sizeZat must be one of the common ZEC sizes");
    if (typeof body.recipient !== "string") throw new RelayerError(400, "recipient must be a Solana address");
    try {
      new PublicKey(body.recipient);
    } catch {
      throw new RelayerError(400, "recipient must be a Solana address");
    }
    // 1Click checks the address itself; this only keeps junk out of the request.
    if (typeof body.refundTo !== "string" || !/^(u1|utest1|uregtest1|t1|t3)[0-9a-zA-Z]{20,500}$/.test(body.refundTo)) {
      throw new RelayerError(400, "refundTo must be a Zcash unified or transparent address");
    }
    if (isSanctionedSolana(body.recipient) || isSanctionedZcash(body.refundTo)) throw new RelayerError(451, SANCTIONED_MESSAGE);

    const request = zecInQuoteRequest({
      amountOut: size + this.shieldFeeZat,
      recipient: body.recipient,
      refundTo: body.refundTo,
      deadline: new Date((this.options.now ?? Date.now)() + QUOTE_DEADLINE_MS),
    });
    const response = await this.oneClick("POST", "/v0/quote", request);
    return response as OneClickQuoteResponse;
  }

  async exitQuote(body: { mint?: unknown; amount?: unknown; recipient?: unknown; refundTo?: unknown }): Promise<OneClickQuoteResponse> {
    const origin = typeof body.mint === "string" ? ONE_CLICK_ON_SOLANA[body.mint] : undefined;
    if (!origin) throw new RelayerError(400, "mint must be ZEC, SOL or USDC on Solana");
    const amount = typeof body.amount === "string" && /^\d+$/.test(body.amount) ? BigInt(body.amount) : null;
    if (amount === null || amount <= 0n || amount > MAX_EXIT_UNITS) throw new RelayerError(400, "amount must be a positive whole number of base units");
    // Unified only: the payout lands shielded.
    if (typeof body.recipient !== "string" || !/^(u1|utest1|uregtest1)[0-9a-z]{20,500}$/.test(body.recipient)) {
      throw new RelayerError(400, "recipient must be a Zcash unified address");
    }
    if (typeof body.refundTo !== "string") throw new RelayerError(400, "refundTo must be a Solana address");
    try {
      new PublicKey(body.refundTo);
    } catch {
      throw new RelayerError(400, "refundTo must be a Solana address");
    }
    if (isSanctionedZcash(body.recipient) || isSanctionedSolana(body.refundTo)) throw new RelayerError(451, SANCTIONED_MESSAGE);
    const request = zecOutQuoteRequest({
      originAsset: origin.assetId,
      amountIn: amount,
      recipient: body.recipient,
      refundTo: body.refundTo,
      deadline: new Date((this.options.now ?? Date.now)() + QUOTE_DEADLINE_MS),
    });
    return (await this.oneClick("POST", "/v0/quote", request)) as OneClickQuoteResponse;
  }

  /// Where a deposit address's swap has got to.
  async status(body: { depositAddress?: unknown }): Promise<{ status: OneClickStatus }> {
    // Zcash (t1/t3; tm/t2 on testnet, for the demo's stand-in) on the way in, Solana on the way out.
    if (typeof body.depositAddress !== "string" || !/^((t[13]|tm|t2)[0-9a-zA-Z]{20,60}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(body.depositAddress)) {
      throw new RelayerError(400, "depositAddress must be a 1Click deposit address");
    }
    const response = (await this.oneClick("GET", `/v0/status?depositAddress=${encodeURIComponent(body.depositAddress)}`)) as {
      status?: OneClickStatus;
    };
    if (!response.status) throw new RelayerError(502, "1Click answered without a status");
    // Only the status: the rest names transactions this relayer has no reason to pass along.
    return { status: response.status };
  }

  /// The table a shield's fixed accounts are looked up in, created on first use.
  async ensureLookupTable(): Promise<AddressLookupTableAccount> {
    if (this.lookupTable) return this.lookupTable;
    const { connection, wallet, programId, zecMint, zecAssetId, lookupTableFile } = this.options;
    const addresses = [
      ComputeBudgetProgram.programId,
      TOKEN_PROGRAM_ID,
      SystemProgram.programId,
      programId,
      PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], programId)[0],
      splPoolAssetPda(programId, zecAssetId),
      poolAssetTreePda(programId, zecAssetId),
      poolAssetVaultPda(programId, zecAssetId),
      eventAuthorityPda(programId),
      zecMint,
      this.feeAccount,
    ];
    if (lookupTableFile && existsSync(lookupTableFile)) {
      const saved = new PublicKey(JSON.parse(readFileSync(lookupTableFile, "utf8")).address);
      const account = (await connection.getAddressLookupTable(saved)).value;
      const holds = account?.state.addresses.map((address) => address.toBase58()) ?? [];
      if (
        account &&
        account.state.authority?.equals(wallet.publicKey) &&
        addresses.every((address) => holds.includes(address.toBase58()))
      ) {
        this.lookupTable = account;
        return account;
      }
    }
    const [create, table] = AddressLookupTableProgram.createLookupTable({
      authority: wallet.publicKey,
      payer: wallet.publicKey,
      recentSlot: await connection.getSlot("finalized"),
    });
    const extend = AddressLookupTableProgram.extendLookupTable({
      payer: wallet.publicKey,
      authority: wallet.publicKey,
      lookupTable: table,
      addresses,
    });
    await sendAndConfirmTransaction(connection, new Transaction().add(create, extend), [wallet], { commitment: "confirmed" });
    // A table is usable from the slot after its last extension.
    const extendedAt = await connection.getSlot("confirmed");
    while ((await connection.getSlot("confirmed")) <= extendedAt) await new Promise((resolve) => setTimeout(resolve, 200));
    const account = (await connection.getAddressLookupTable(table)).value;
    if (!account) throw new Error("the NEAR shield lookup table didn't land");
    if (lookupTableFile) writeFileSync(lookupTableFile, JSON.stringify({ address: table.toBase58() }) + "\n");
    this.lookupTable = account;
    return account;
  }

  async shield(body: { transaction?: unknown; lastValidBlockHeight?: unknown }): Promise<string> {
    if (typeof body.transaction !== "string") throw new RelayerError(400, "transaction must be base64");
    if (typeof body.lastValidBlockHeight !== "number" || !Number.isSafeInteger(body.lastValidBlockHeight)) {
      throw new RelayerError(400, "lastValidBlockHeight must be the blockhash's last valid height");
    }
    let transaction: VersionedTransaction;
    try {
      transaction = VersionedTransaction.deserialize(Buffer.from(body.transaction, "base64"));
    } catch {
      throw new RelayerError(400, "transaction doesn't decode");
    }
    const table = await this.ensureLookupTable();
    const decoded = decodeShield(transaction, table);
    if (typeof decoded === "string") throw new RelayerError(400, `refused to pay for this shield: ${decoded}`);
    const problem = this.shieldProblem(decoded);
    if (problem) throw new RelayerError(400, `refused to pay for this shield: ${problem}`);

    const { connection, wallet } = this.options;
    transaction.sign([wallet]);
    if (!signaturesVerify(transaction)) throw new RelayerError(400, "the stealth wallet's signature doesn't verify");
    // Simulated first, so a shield that would fail costs nobody a fee.
    const simulation = await connection.simulateTransaction(transaction, { commitment: "confirmed" });
    if (simulation.value.err) {
      throw new RelayerError(400, `the shield would fail: ${JSON.stringify(simulation.value.err)} ${(simulation.value.logs ?? []).slice(-3).join(" | ")}`);
    }
    const { lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const signature = await connection.sendTransaction(transaction);
    const result = await connection.confirmTransaction(
      { signature, blockhash: decoded.recentBlockhash, lastValidBlockHeight: Math.min(body.lastValidBlockHeight, lastValidBlockHeight) },
      "confirmed"
    );
    if (result.value.err) throw new RelayerError(502, `shield ${signature} failed after simulation: ${JSON.stringify(result.value.err)}`);
    return signature;
  }

  /// Why this relayer won't sign this shield, or null.
  shieldProblem(transaction: DecodedShield): string | null {
    const relayer = this.options.wallet.publicKey;
    const { programId, zecMint } = this.options;
    if (!transaction.payerKey.equals(relayer)) return "the fee payer isn't this relayer";
    if (transaction.signers.length !== 2 || !transaction.signers[0].equals(relayer)) {
      return "a shield is signed by this relayer and the stealth wallet, nobody else";
    }
    const instructions = transaction.instructions;
    if (instructions.length !== 3) return "a shield is exactly three instructions";
    const [budget, fee, deposit] = instructions;

    if (!budget.programId.equals(ComputeBudgetProgram.programId)) return "the first instruction isn't a compute limit";
    try {
      if (ComputeBudgetInstruction.decodeInstructionType(budget) !== "SetComputeUnitLimit") return "the first instruction isn't a compute limit";
      if (ComputeBudgetInstruction.decodeSetComputeUnitLimit(budget).units > MAX_SHIELD_COMPUTE_UNITS) return "the compute limit is too high";
    } catch {
      return "the first instruction isn't a compute limit";
    }

    if (!deposit.programId.equals(programId)) return "the third instruction isn't this pool's";
    if (deposit.data.length < 8 + 1 || !deposit.data.subarray(0, 8).equals(this.depositDiscriminator)) {
      return "the third instruction isn't a deposit";
    }
    const accountAt = (name: DepositAccount) => deposit.keys[this.accountIndex[name]]?.pubkey;
    const depositor = accountAt("depositor");
    if (!depositor || depositor.equals(relayer) || !depositor.equals(transaction.signers[1])) {
      return "the depositor must be the stealth wallet that signed";
    }
    if (!accountAt("mint")?.equals(zecMint)) return "only ZEC is shielded this way";
    if (!accountAt("payer")?.equals(relayer)) return "the deposit's payer isn't this relayer";
    const amountOffset = deposit.data.length - (8 + 8 + 64 + 128 + 64);
    const amount = deposit.data.readBigUInt64LE(amountOffset);
    const depositFee = deposit.data.readBigUInt64LE(amountOffset + 8);
    if (!this.sizes.includes(amount - depositFee)) return "the note isn't a common size";

    if (!fee.programId.equals(TOKEN_PROGRAM_ID)) return "the second instruction isn't the shield fee";
    try {
      const decoded = decodeTransferCheckedInstruction(fee, TOKEN_PROGRAM_ID);
      if (!decoded.keys.destination.pubkey.equals(this.feeAccount)) return "the shield fee isn't paid to this relayer";
      if (!decoded.keys.mint.pubkey.equals(zecMint)) return "the shield fee isn't ZEC";
      if (!decoded.keys.owner.pubkey.equals(depositor)) return "the shield fee isn't paid by the stealth wallet";
      if (!decoded.keys.source.pubkey.equals(getAssociatedTokenAddressSync(zecMint, depositor, true))) {
        return "the shield fee doesn't come from the stealth wallet's ZEC";
      }
      if (decoded.data.amount < this.shieldFeeZat) return "the shield fee is too small";
    } catch {
      return "the second instruction isn't the shield fee";
    }

    for (const [position, instruction] of instructions.entries()) {
      for (const [index, key] of instruction.keys.entries()) {
        if (!key.pubkey.equals(relayer)) continue;
        if (position === 2 && index === this.accountIndex.payer) continue;
        return "this relayer's key appears where it would sign for something else";
      }
    }
    return null;
  }

  /// Set by `ensureLookupTable`, or given (tests).
  private lookupTable: AddressLookupTableAccount | undefined;

  private async oneClick(method: "GET" | "POST", route: string, body?: unknown): Promise<unknown> {
    const fetch_ = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await fetch_(`${this.options.oneClickUrl ?? ONE_CLICK_BASE_URL}${route}`, {
        method,
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new RelayerError(502, `1Click unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = (await response.json().catch(() => ({}))) as { message?: string };
    if (!response.ok) throw new RelayerError(response.status >= 500 ? 502 : 400, `1Click: ${parsed.message ?? response.statusText}`);
    return parsed;
  }
}
