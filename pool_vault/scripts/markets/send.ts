import { Connection, PublicKey, Signer, Transaction, VersionedTransaction } from "@solana/web3.js";
import { TransactionBuilder } from "@orca-so/common-sdk";

/// A `StealthWallet`, or an Anchor `Wallet` around an ordinary keypair.
export interface SigningWallet {
  publicKey: PublicKey;
  signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T>;
}

export async function sendAsWallet(
  connection: Connection,
  wallet: SigningWallet,
  transaction: Transaction | VersionedTransaction,
  signers: Signer[] = []
): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  if (transaction instanceof VersionedTransaction) {
    transaction.message.recentBlockhash = blockhash;
    if (signers.length) transaction.sign(signers);
  } else {
    transaction.recentBlockhash = blockhash;
    transaction.feePayer = transaction.feePayer ?? wallet.publicKey;
    if (signers.length) transaction.partialSign(...signers);
  }
  await wallet.signTransaction(transaction);
  const signature = await connection.sendRawTransaction(transaction.serialize());
  const result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (result.value.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(result.value.err)}`);
  return signature;
}

export async function sendBuilderAsWallet(connection: Connection, wallet: SigningWallet, builder: TransactionBuilder): Promise<string> {
  const { transaction, signers } = await builder.build();
  return sendAsWallet(connection, wallet, transaction, signers);
}
