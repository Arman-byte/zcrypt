// SolanaActions backed by the real zcrypt program.

import { VaultChain } from "./vault_chain";
import * as anchor from "@coral-xyz/anchor";
import { readFileSync } from "fs";
import * as path from "path";
import { createPrivateKey, randomBytes, KeyObject } from "crypto";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  Signer,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TokenAccountNotFoundError,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Percentage } from "@orca-so/common-sdk";
import type { Zcrypt } from "../target/types/zcrypt";
import { ASSETS, Asset, JoinSplitSettlementBatch, OpActionName, UnsettledJoinSplitOp } from "./planner";
import { STEALTH_TOPUP_LAMPORTS } from "./op_payload";
import { ASSET_DECIMALS } from "./prices";
import { OpAction, decodeJoinSplitPayload } from "./op_payload";
import { NotSentError, SolanaActions, SwapAsset, SwapNotSentError } from "./service";
import { complianceSharedSecret, decryptComplianceEnvelope } from "../scripts/stealth";
import {
  RootOnlyTree,
  emptyNote,
  encryptNote,
  generateJoinSplitProof,
  joinSplitExtDataHash,
  eventAuthorityPda,
  nullifierBucketAccounts,
  poolAssetTreePda,
  poolAssetVaultPda,
  splPoolAssetPda,
} from "../scripts/join_split";
import { withdrawFeeBpsAt } from "../scripts/pool_fees";
import { NO_RECIPIENT, openingArg, payoutSalt } from "../scripts/payout";

/// A fresh field element for an unused input slot's key and blinding.
function randomFieldElement(): bigint {
  const bytes = randomBytes(32);
  bytes[0] = 0; // keeps the value inside BN254's scalar field
  return BigInt(`0x${bytes.toString("hex")}`);
}
import { MARKETS } from "../scripts/markets/addresses";
import { loadOrcaMarket, quoteOrcaSwap } from "../scripts/markets/orca";
import { sendAsWallet } from "../scripts/markets/send";

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export function intentKeyFromRaw(raw: Buffer): KeyObject {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

/// The wire format's action numbers as the planner's names.
const ACTION_NAMES: Record<OpAction, OpActionName> = {
  [OpAction.WithdrawToSolana]: "WithdrawToSolana",
  [OpAction.ExitToZcash]: "ExitToZcash",
  [OpAction.Internal]: "Internal",
  [OpAction.Cover]: "Cover",
};

type TokenBalances = { owner?: string; mint: string; uiTokenAmount: { amount: string } }[] | null | undefined;

export class AnchorSolanaActions implements SolanaActions {
  private constructor(
    private readonly program: anchor.Program<Zcrypt>,
    private readonly wallet: Keypair,
    private readonly complianceKey: KeyObject,
    private readonly mints: { zec: PublicKey; usdc: PublicKey },
    private readonly swaps: { zecSol: PublicKey; zecUsdc: PublicKey; slippageBps: number }
  ) {
    this.vaults = new VaultChain(program.provider.connection, program, wallet, complianceKey);
  }

  /// Liquidity vaults' window boundaries, signed by the operator — this wallet (vault_chain.ts).
  readonly vaults: VaultChain;

  static create(options: {
    connection: Connection;
    wallet: Keypair;
    /// Raw 32-byte X25519 private key matching the on-chain compliance_viewing_pubkey.
    complianceKeyRaw: Buffer;
    zecMint: PublicKey;
    usdcMint: PublicKey;
    /// Orca pools the federation trades on.
    swapPools?: { zecSol: PublicKey; zecUsdc: PublicKey };
    swapSlippageBps: number;
  }): AnchorSolanaActions {
    const provider = new anchor.AnchorProvider(options.connection, new anchor.Wallet(options.wallet), {
      commitment: "confirmed",
    });
    const idl = JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "zcrypt.json"), "utf8"));
    const program = new anchor.Program<Zcrypt>(idl, provider);
    const complianceKey = createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, options.complianceKeyRaw]),
      format: "der",
      type: "pkcs8",
    });
    const pools = options.swapPools ?? { zecSol: MARKETS.orca.zecSol, zecUsdc: MARKETS.orca.zecUsdc };
    return new AnchorSolanaActions(
      program,
      options.wallet,
      complianceKey,
      { zec: options.zecMint, usdc: options.usdcMint },
      { ...pools, slippageBps: options.swapSlippageBps }
    );
  }

  private pda(...seeds: Buffer[]): PublicKey {
    return PublicKey.findProgramAddressSync(seeds, this.program.programId)[0];
  }

  private get connection(): Connection {
    return this.program.provider.connection;
  }

  /// Refuses to run with any key but the program's operator.
  async requireOperatorKey(): Promise<void> {
    const config = await this.program.account.solFederationConfig.fetch(this.pda(Buffer.from("sol_federation")));
    if (config.authority.equals(this.wallet.publicKey)) {
      throw new Error("the federation wallet is the program authority; run with the operator key and keep the authority offline");
    }
    if (!config.operator.equals(this.wallet.publicKey)) {
      throw new Error(`the federation wallet is not the program's operator (${config.operator.toBase58()})`);
    }
  }

  async depositAssetNote(
    assetId: number,
    address: { notePubkey: Buffer; viewPubkey: Buffer },
    amount: bigint,
    _source: string
  ): Promise<string> {
    // Everything up to the send moves nothing: a failure there is retried.
    let call: { rpc(): Promise<string> };
    try {
      const splPoolAsset = splPoolAssetPda(this.program.programId, assetId);
      const asset = await this.program.account.splPoolAsset.fetch(splPoolAsset);

      const treeAccount = await this.program.account.poolAssetTree.fetch(poolAssetTreePda(this.program.programId, assetId));
      const currentRoot = (treeAccount.roots as number[][])[treeAccount.currentRootIndex as number];
      const tree = new RootOnlyTree(BigInt(`0x${Buffer.from(currentRoot).toString("hex")}`));

      const to = {
        notePubkey: BigInt(`0x${address.notePubkey.toString("hex")}`),
        viewPubkey: address.viewPubkey,
      };
      // Two outputs, always: the note, and an empty second one.
      const funded = await encryptNote(to, amount);
      const empty = await encryptNote(to, 0n);
      const notes = [funded.ciphertext, empty.ciphertext];

      const inputs: [any, any] = [
        { note: await emptyNote(randomFieldElement(), randomFieldElement()), leafIndex: 0 },
        { note: await emptyNote(randomFieldElement(), randomFieldElement()), leafIndex: 0 },
      ];
      const extDataHash = await joinSplitExtDataHash(
        assetId,
        this.wallet.publicKey,
        0n,
        Buffer.alloc(32),
        notes
      );
      const proof = await generateJoinSplitProof(inputs, [funded.note, empty.note], tree, extDataHash, {
        depositing: amount,
      });
      call = this.program.methods
        .poolDepositAsset(
          assetId,
          proof.root,
          proof.nullifiers,
          proof.commitments,
          notes.map((note) => [...note]),
          new anchor.BN(amount.toString()),
          new anchor.BN(0),
          proof.proofA,
          proof.proofB,
          proof.proofC
        )
        .accounts({
          depositor: this.wallet.publicKey,
          federationConfig: this.pda(Buffer.from("sol_federation")),
          splPoolAsset,
          poolAssetTree: poolAssetTreePda(this.program.programId, assetId),
          mint: asset.mint,
          depositorTokenAccount: getAssociatedTokenAddressSync(asset.mint, this.wallet.publicKey),
          poolTokenVault: poolAssetVaultPda(this.program.programId, assetId),
          ...nullifierBucketAccounts(this.program.programId, proof.nullifiers),
          feeTreasury: null,
          payer: null,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          eventAuthority: eventAuthorityPda(this.program.programId),
          program: this.program.programId,
        } as any)
        .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 })]);
    } catch (err) {
      throw new NotSentError(`note not built: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      return await call.rpc();
    } catch (err) {
      if (certainlyFailed(err)) throw new NotSentError(`note refused: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  /// Which token a pool asset holds.
  async poolAssetKind(assetId: number): Promise<Asset | null> {
    try {
      return await this.assetForPoolAsset(assetId);
    } catch (err) {
      // No such asset account: nothing to fund.
      if (/Account does not exist|could not find account/i.test(String(err))) return null;
      throw err;
    }
  }

  private async assetForPoolAsset(assetId: number): Promise<Asset | null> {
    let mint = this.poolAssetMints.get(assetId);
    if (!mint) {
      mint = (await this.program.account.splPoolAsset.fetch(splPoolAssetPda(this.program.programId, assetId))).mint as PublicKey;
      this.poolAssetMints.set(assetId, mint);
    }
    return this.assetForMint(mint);
  }
  private readonly poolAssetMints = new Map<number, PublicKey>();

  private assetForMint(mint: PublicKey): Asset | null {
    if (mint.equals(this.mints.zec)) return ASSETS.ZEC;
    if (mint.equals(this.mints.usdc)) return ASSETS.USDC;
    // SOL is held as wrapped SOL: the same token path as every other asset.
    if (mint.equals(NATIVE_MINT)) return ASSETS.SOL;
    return null;
  }

  /// Every join-split operation still awaiting payment, each intent decrypted with the federation's key.
  async unsettledJoinSplitOps(): Promise<UnsettledJoinSplitOp[]> {
    const records = await this.program.account.joinSplitOpRecord.all();
    // Read once per scan, not cached: the authority can change them.
    const fees = new Map<number, Parameters<typeof withdrawFeeBpsAt>[0]>();
    for (const assetId of new Set(records.map(({ account }) => account.assetId as number))) {
      const asset = await this.program.account.splPoolAsset.fetch(splPoolAssetPda(this.program.programId, assetId));
      fees.set(assetId, {
        withdrawFeeBps: asset.withdrawFeeBps,
        prevWithdrawFeeBps: asset.prevWithdrawFeeBps,
        withdrawFeeChangedAt: asset.withdrawFeeChangedAt.toNumber(),
      });
    }
    const ops: UnsettledJoinSplitOp[] = [];
    for (const { publicKey, account } of records) {
      const createdAt = account.createdAt.toNumber();
      const op: UnsettledJoinSplitOp = {
        id: publicKey.toBase58(),
        assetId: account.assetId,
        asset: await this.assetForPoolAsset(account.assetId),
        owed: BigInt(account.owed.toString()),
        feeZat: BigInt(account.fee.toString()),
        withdrawFeeBps: withdrawFeeBpsAt(fees.get(account.assetId)!, createdAt),
        createdAt,
        payoutCommitment: Buffer.from(account.payoutCommitment),
      };
      try {
        const plaintext = decryptComplianceEnvelope(this.complianceKey, {
          ephemeralPubkey: Buffer.from(account.ephemeralPubkey),
          iv: Buffer.from(account.iv),
          ciphertext: Buffer.from(account.ciphertext),
          tag: Buffer.from(account.tag),
        });
        const payload = decodeJoinSplitPayload(plaintext);
        op.action = ACTION_NAMES[payload.action];
        op.recipient = payload.recipient;
        op.payoutSalt = payoutSalt(
          complianceSharedSecret(this.complianceKey, Buffer.from(account.ephemeralPubkey)),
          Buffer.from(account.ephemeralPubkey)
        );
        op.payoutAmount = payload.payoutAmount;
        op.zcashAddress = payload.zcashAddress;
        if (payload.refundTo) {
          op.refundTo = {
            notePubkey: Buffer.from(payload.refundTo.notePubkey.toString(16).padStart(64, "0"), "hex"),
            viewPubkey: payload.refundTo.viewPubkey,
          };
        }
      } catch (err) {
        op.problem = `payload could not be read: ${err instanceof Error ? err.message : String(err)}`;
      }
      ops.push(op);
    }
    return ops;
  }

  /// Pays a planned join-split batch and closes its operations, in one transaction.
  async settleJoinSplitBatch(batch: JoinSplitSettlementBatch): Promise<string> {
    const opIds = batch.opIds.map((id) => new PublicKey(id));
    const opRecords = await this.program.account.joinSplitOpRecord.fetchMultiple(opIds);
    const payers = opRecords.map((record, i) => {
      if (!record) throw new Error(`join-split operation ${opIds[i].toBase58()} is no longer on chain`);
      return record.payer;
    });
    const splPoolAsset = splPoolAssetPda(this.program.programId, batch.assetId);
    const asset = await this.program.account.splPoolAsset.fetch(splPoolAsset);
    const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });

    const own = getAssociatedTokenAddressSync(asset.mint, this.wallet.publicKey);
    const setUp = [createAssociatedTokenAccountIdempotentInstruction(this.wallet.publicKey, own, this.wallet.publicKey, asset.mint)];
    // One token account per opening: the wallet's for a withdrawal, the operator's own (unused) otherwise.
    const recipients = batch.openings.map((opening) => {
      if (opening.recipient.equals(NO_RECIPIENT)) return own;
      const account = getAssociatedTokenAddressSync(asset.mint, opening.recipient);
      setUp.push(
        createAssociatedTokenAccountIdempotentInstruction(this.wallet.publicKey, account, opening.recipient, asset.mint),
        SystemProgram.transfer({
          fromPubkey: this.wallet.publicKey,
          toPubkey: opening.recipient,
          lamports: Number(STEALTH_TOPUP_LAMPORTS),
        })
      );
      return account;
    });

    return this.program.methods
      .settleJoinSplitBatch(batch.assetId, opIds.length, batch.openings.map(openingArg))
      .accounts({
        operator: this.wallet.publicKey,
        federationConfig: this.pda(Buffer.from("sol_federation")),
        splPoolAsset,
        mint: asset.mint,
        poolTokenVault: poolAssetVaultPda(this.program.programId, batch.assetId),
        operatorToken: own,
        tokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .remainingAccounts([...opIds.map(writable), ...payers.map(writable), ...recipients.map(writable)])
      .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...setUp])
      .rpc();
  }

  zecBalance(): Promise<bigint> {
    return this.tokenBalance(this.mints.zec);
  }

  usdcBalance(): Promise<bigint> {
    return this.tokenBalance(this.mints.usdc);
  }

  private async tokenBalance(mint: PublicKey): Promise<bigint> {
    try {
      return (await getAccount(this.connection, getAssociatedTokenAddressSync(mint, this.wallet.publicKey))).amount;
    } catch (err) {
      if (err instanceof TokenAccountNotFoundError) return 0n;
      throw err;
    }
  }

  async swapToZec(asset: SwapAsset, amount: bigint, minZatOut: bigint): Promise<{ signature: string; receivedZat: bigint }> {
    const signature = await this.sendOrcaSwap(asset, "sellAsset", amount, (worstZatOut) =>
      worstZatOut < minZatOut ? `its worst-case fill, ${worstZatOut} zat, is below the oracle bound of ${minZatOut}` : null
    );
    const [receivedZat] = await this.tokenChanges(signature, [this.mints.zec]);
    return { signature, receivedZat };
  }

  async buyZecWithUsdc(zat: bigint, maxUsdcIn: bigint): Promise<{ signature: string; receivedZat: bigint; spentUsdc: bigint }> {
    const signature = await this.sendOrcaSwap(ASSETS.USDC, "buyZec", zat, (worstUsdcIn) =>
      worstUsdcIn > maxUsdcIn
        ? `its worst-case cost, ${worstUsdcIn} USDC base units, is above the oracle bound of ${maxUsdcIn}`
        : null
    );
    const [receivedZat, usdcChange] = await this.tokenChanges(signature, [this.mints.zec, this.mints.usdc]);
    return { signature, receivedZat, spentUsdc: -usdcChange };
  }

  async buyAssetWithZec(asset: SwapAsset, amount: bigint, maxZatIn: bigint): Promise<{ signature: string; spentZat: bigint }> {
    const own = getAssociatedTokenAddressSync(NATIVE_MINT, this.wallet.publicKey);
    const wrap =
      asset === ASSETS.SOL
        ? [
            createAssociatedTokenAccountIdempotentInstruction(this.wallet.publicKey, own, this.wallet.publicKey, NATIVE_MINT),
            SystemProgram.transfer({ fromPubkey: this.wallet.publicKey, toPubkey: own, lamports: amount }),
            createSyncNativeInstruction(own),
          ]
        : [];
    const signature = await this.sendOrcaSwap(
      asset,
      "buyAsset",
      amount,
      (worstZatIn) => (worstZatIn > maxZatIn ? `its worst-case cost, ${worstZatIn} zat, is above the bound of ${maxZatIn}` : null),
      wrap
    );
    const [zecChange] = await this.tokenChanges(signature, [this.mints.zec]);
    return { signature, spentZat: -zecChange };
  }

  async depositBoughtNote(assetId: number, address: { notePubkey: Buffer; viewPubkey: Buffer }, amount: bigint): Promise<string> {
    try {
      const asset = await this.program.account.splPoolAsset.fetch(splPoolAssetPda(this.program.programId, assetId));
      // A SOL swap since the buy may have unwrapped it (sendOrcaSwap).
      if (asset.mint.equals(NATIVE_MINT)) await this.wrapAtLeast(amount);
    } catch (err) {
      throw new NotSentError(`note not prepared: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.depositAssetNote(assetId, address, amount, "bought note");
  }

  /// Tops the wallet's wrapped-SOL account up to `amount` from its lamports.
  private async wrapAtLeast(amount: bigint): Promise<void> {
    const own = getAssociatedTokenAddressSync(NATIVE_MINT, this.wallet.publicKey);
    const held = await this.tokenBalance(NATIVE_MINT);
    if (held >= amount) return;
    const wrap = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(this.wallet.publicKey, own, this.wallet.publicKey, NATIVE_MINT),
      SystemProgram.transfer({ fromPubkey: this.wallet.publicKey, toPubkey: own, lamports: amount - held }),
      createSyncNativeInstruction(own)
    );
    await sendAsWallet(this.connection, new anchor.Wallet(this.wallet), wrap);
  }

  async returnCover(asset: Asset, amount: bigint, relayer: string, maxZatIn: bigint): Promise<{ signature: string; spentZat: bigint }> {
    const owner = new PublicKey(relayer);
    const mint = asset === ASSETS.ZEC ? this.mints.zec : asset === ASSETS.SOL ? NATIVE_MINT : this.mints.usdc;
    const destination = getAssociatedTokenAddressSync(mint, owner);
    const wallet = new anchor.Wallet(this.wallet);
    try {
      if (!(await this.connection.getAccountInfo(destination))) {
        const open = createAssociatedTokenAccountIdempotentInstruction(this.wallet.publicKey, destination, owner, mint);
        await sendAsWallet(this.connection, wallet, new Transaction().add(open));
      }
    } catch (err) {
      throw new SwapNotSentError(`couldn't open the relayer's ${asset} account: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (asset === ASSETS.ZEC) {
      const source = getAssociatedTokenAddressSync(this.mints.zec, this.wallet.publicKey);
      const transfer = createTransferCheckedInstruction(source, this.mints.zec, destination, this.wallet.publicKey, amount, ASSET_DECIMALS.ZEC);
      return { signature: await sendAsWallet(this.connection, wallet, new Transaction().add(transfer)), spentZat: amount };
    }

    const deliver =
      asset === ASSETS.SOL
        ? [
            SystemProgram.transfer({ fromPubkey: this.wallet.publicKey, toPubkey: destination, lamports: amount }),
            createSyncNativeInstruction(destination),
          ]
        : [
            createTransferCheckedInstruction(
              getAssociatedTokenAddressSync(this.mints.usdc, this.wallet.publicKey),
              this.mints.usdc,
              destination,
              this.wallet.publicKey,
              amount,
              ASSET_DECIMALS.USDC
            ),
          ];
    const signature = await this.sendOrcaSwap(
      asset,
      "buyAsset",
      amount,
      (worstZatIn) => (worstZatIn > maxZatIn ? `its worst-case cost, ${worstZatIn} zat, is above the bound of ${maxZatIn}` : null),
      deliver
    );
    const [zecChange] = await this.tokenChanges(signature, [this.mints.zec]);
    return { signature, spentZat: -zecChange };
  }

  private async sendOrcaSwap(
    asset: SwapAsset,
    mode: "sellAsset" | "buyZec" | "buyAsset",
    amount: bigint,
    refuse: (worstCase: bigint) => string | null,
    after: TransactionInstruction[] = []
  ): Promise<string> {
    const wallet = new anchor.Wallet(this.wallet);
    let payload: { transaction: Transaction | VersionedTransaction; signers: Signer[] };
    try {
      // The Orca SDK pays SOL in from lamports, so wrapped SOL a settlement delivered is unwrapped first.
      if (asset === ASSETS.SOL) await this.unwrapSol(wallet);
      const poolAddress = asset === ASSETS.SOL ? this.swaps.zecSol : this.swaps.zecUsdc;
      const assetMint = asset === ASSETS.SOL ? NATIVE_MINT : this.mints.usdc;
      const market = await loadOrcaMarket(this.connection, wallet, poolAddress);
      const { tokenMintA, tokenMintB } = market.pool.getData();
      const poolMints = [tokenMintA, tokenMintB];
      if (!poolMints.some((mint) => mint.equals(this.mints.zec)) || !poolMints.some((mint) => mint.equals(assetMint))) {
        throw new Error(`pool ${poolAddress.toBase58()} doesn't pair ${asset} with Zolana ZEC`);
      }
      const slippage = Percentage.fromFraction(this.swaps.slippageBps, 10_000);
      const quote = await quoteOrcaSwap(market, mode === "buyZec" ? this.mints.zec : assetMint, amount, mode !== "sellAsset", slippage);
      const refusal = refuse(BigInt(quote.otherAmountThreshold.toString()));
      if (refusal) throw new Error(refusal);
      const builder = await market.pool.swap(quote);
      if (after.length > 0) builder.prependInstruction({ instructions: [], cleanupInstructions: after, signers: [] });
      payload = await builder.build();
    } catch (err) {
      throw new SwapNotSentError(`${asset} swap not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      return await sendAsWallet(this.connection, wallet, payload.transaction, payload.signers);
    } catch (err) {
      // Refused at preflight, or landed and failed: either way nothing moved.
      if (certainlyFailed(err)) throw new SwapNotSentError(`${asset} swap refused: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  private async unwrapSol(wallet: anchor.Wallet): Promise<void> {
    const account = getAssociatedTokenAddressSync(NATIVE_MINT, this.wallet.publicKey);
    if (!(await this.connection.getAccountInfo(account))) return;
    const close = createCloseAccountInstruction(account, this.wallet.publicKey, this.wallet.publicKey);
    await sendAsWallet(this.connection, wallet, new Transaction().add(close));
  }

  private async tokenChanges(signature: string, mints: PublicKey[]): Promise<bigint[]> {
    const owner = this.wallet.publicKey.toBase58();
    const balance = (balances: TokenBalances, mint: PublicKey) =>
      BigInt(balances?.find((b) => b.owner === owner && b.mint === mint.toBase58())?.uiTokenAmount.amount ?? "0");
    for (let attempt = 1; ; attempt++) {
      const transaction = await this.connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (transaction?.meta) {
        const { preTokenBalances, postTokenBalances } = transaction.meta;
        return mints.map((mint) => balance(postTokenBalances, mint) - balance(preTokenBalances, mint));
      }
      if (attempt === 5) throw new Error(`swap ${signature} confirmed, but its transaction couldn't be read`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

function certainlyFailed(err: unknown): boolean {
  return err instanceof SendTransactionError || err instanceof anchor.AnchorError || err instanceof anchor.ProgramError;
}
