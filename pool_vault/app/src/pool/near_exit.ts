import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

export function exitLamportsNeeded(mint: PublicKey): bigint {
  const fee = 10_000n;
  return mint.equals(NATIVE_MINT) ? fee : fee + 2_039_280n;
}

/// The exit, unsigned, paid by `wallet`: everything it holds of `mint` to 1Click's `depositAddress`.
export function nearExitTransaction(options: {
  mint: PublicKey;
  decimals: number;
  wallet: PublicKey;
  depositAddress: PublicKey;
  amount: bigint;
  blockhash: string;
  lastValidBlockHeight: number;
}): Transaction {
  const { mint, decimals, wallet, depositAddress, amount, blockhash, lastValidBlockHeight } = options;
  const from = getAssociatedTokenAddressSync(mint, wallet, true);
  const transaction = new Transaction({ feePayer: wallet, blockhash, lastValidBlockHeight });
  if (mint.equals(NATIVE_MINT)) {
    return transaction.add(
      createCloseAccountInstruction(from, wallet, wallet),
      SystemProgram.transfer({ fromPubkey: wallet, toPubkey: depositAddress, lamports: amount })
    );
  }
  const to = getAssociatedTokenAddressSync(mint, depositAddress, true);
  return transaction.add(
    createAssociatedTokenAccountIdempotentInstruction(wallet, to, depositAddress, mint),
    createTransferCheckedInstruction(from, mint, to, wallet, amount, decimals),
    createCloseAccountInstruction(from, wallet, wallet)
  );
}
