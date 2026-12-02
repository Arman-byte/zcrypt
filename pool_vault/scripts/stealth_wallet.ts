import { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { signWithScalar } from "./stealth";

export class StealthWallet {
  constructor(readonly publicKey: PublicKey, private readonly scalar: bigint) {}

  async signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T> {
    const message =
      transaction instanceof VersionedTransaction
        ? Buffer.from(transaction.message.serialize())
        : transaction.serializeMessage();
    const signature = signWithScalar(this.scalar, this.publicKey.toBuffer(), message);
    transaction.addSignature(this.publicKey, signature);
    return transaction;
  }

  async signAllTransactions<T extends Transaction | VersionedTransaction>(transactions: T[]): Promise<T[]> {
    for (const transaction of transactions) await this.signTransaction(transaction);
    return transactions;
  }
}
