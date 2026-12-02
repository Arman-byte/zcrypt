// What the federation can commit.

export const TRUSTED_CONFIRMATIONS = 3;
export const UNTRUSTED_CONFIRMATIONS = 10;

export interface ShieldedNote {
  valueZat: bigint;
  confirmations: number;
  walletInternal: boolean;
}

export interface ZcashBalance {
  /// Every unspent shielded note in the account, spendable or not.
  totalZat: bigint;
  /// What a z_sendmany could spend right now.
  spendableZat: bigint;
}

export function zcashBalance(notes: ShieldedNote[]): ZcashBalance {
  let totalZat = 0n;
  let spendableZat = 0n;
  for (const note of notes) {
    totalZat += note.valueZat;
    if (note.confirmations >= (note.walletInternal ? TRUSTED_CONFIRMATIONS : UNTRUSTED_CONFIRMATIONS)) {
      spendableZat += note.valueZat;
    }
  }
  return { totalZat, spendableZat };
}

export interface StockPosition {
  /// Zolana ZEC in the operator's wallet.
  solanaZecZat: bigint;
  zcash: ZcashBalance;
  /// Committed to notes that are scheduled but not yet inserted.
  owedOnSolanaZat: bigint;
  owedOnZcashZat: bigint;
  zcashUnminedChangeZat: bigint;
}

export interface FreeStock {
  solanaZat: bigint;
  /// What payouts can commit now: unowed and spendable.
  zcashZat: bigint;
  /// The Zcash stock no one is owed, spendable or not, counting change still being mined.
  zcashUnownedZat: bigint;
}

export function freeStock(position: StockPosition): FreeStock {
  const solana = position.solanaZecZat - position.owedOnSolanaZat;
  const unowed = position.zcash.totalZat - position.owedOnZcashZat;
  const zcash = unowed < position.zcash.spendableZat ? unowed : position.zcash.spendableZat;
  const held = unowed + position.zcashUnminedChangeZat;
  return {
    solanaZat: solana > 0n ? solana : 0n,
    zcashZat: zcash > 0n ? zcash : 0n,
    zcashUnownedZat: held > 0n ? held : 0n,
  };
}
