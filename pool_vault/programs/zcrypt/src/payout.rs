use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::constants::{PAYOUT_COMMITMENT_DOMAIN, PAYOUT_SALT_LEN};
use crate::errors::ZcryptError;
use crate::state::{JoinSplitOpRecord, SplPoolAsset};

/// What a join-split's payout commitment opens to. `recipient` is a wallet (the owner of the token
/// account paid), or the default key for an operation that pays no one but the operator.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PayoutOpening {
    pub recipient: Pubkey,
    pub amount: u64,
    pub salt: [u8; PAYOUT_SALT_LEN],
}

/// `scripts/payout.ts` `payoutCommitment`.
pub fn commitment(recipient: &Pubkey, amount: u64, salt: &[u8; PAYOUT_SALT_LEN]) -> [u8; 32] {
    hashv(&[PAYOUT_COMMITMENT_DOMAIN, recipient.as_ref(), &amount.to_le_bytes(), salt]).to_bytes()
}

/// Checks `opening` against `record` and returns what the recipient is paid; the rest of `owed` is
/// the operator's (the relayer fee, the withdrawal fee, and any operation that pays no wallet).
pub fn open(record: &JoinSplitOpRecord, asset: &SplPoolAsset, opening: &PayoutOpening) -> Result<u64> {
    require!(
        commitment(&opening.recipient, opening.amount, &opening.salt) == record.payout_commitment,
        ZcryptError::PayoutCommitmentMismatch
    );
    if opening.recipient == Pubkey::default() {
        require!(opening.amount == 0, ZcryptError::PayoutCommitmentMismatch);
        return Ok(0);
    }
    require!(opening.amount <= max_payout(record, asset), ZcryptError::PayoutExceedsOwed);
    Ok(opening.amount)
}

/// The most a withdrawal may pay its wallet: `owed` less the relayer fee and the withdrawal fee
/// (`federation/planner.ts`, rounded down the same way).
pub fn max_payout(record: &JoinSplitOpRecord, asset: &SplPoolAsset) -> u64 {
    let net = record.owed.saturating_sub(record.fee);
    let bps = asset.withdraw_fee_bps_at(record.created_at) as u128;
    let withdraw_fee = (net as u128 * bps / 10_000) as u64;
    net - withdraw_fee
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_commitment_binds_every_field() {
        let wallet = Pubkey::new_unique();
        let salt = [7u8; PAYOUT_SALT_LEN];
        let base = commitment(&wallet, 100, &salt);
        assert_ne!(base, commitment(&Pubkey::new_unique(), 100, &salt));
        assert_ne!(base, commitment(&wallet, 101, &salt));
        assert_ne!(base, commitment(&wallet, 100, &[8u8; PAYOUT_SALT_LEN]));
    }
}
