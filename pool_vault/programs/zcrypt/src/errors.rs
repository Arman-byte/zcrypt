use anchor_lang::prelude::*;

#[error_code]
pub enum ZcryptError {
    #[msg("Denomination tier amount must be greater than zero")]
    InvalidDenomination,
    #[msg("Locked amount does not match this tier's fixed denomination")]
    AmountMismatch,
    #[msg("This lock commitment's Zcash destination has already been revealed")]
    AlreadyRevealed,
    #[msg("Reveal submitted before the minimum decorrelation delay has elapsed")]
    RevealTooEarly,
    #[msg("Commitment does not match the provided secret and nullifier")]
    CommitmentMismatch,
    #[msg("Zcash destination exceeds the placeholder maximum stored length")]
    ZcashAddressTooLong,
    #[msg("This lock commitment's ZSA issuance has already been confirmed")]
    AlreadyIssued,
    #[msg("Zcash destination must be revealed before ZSA issuance can be confirmed")]
    NotYetRevealed,
    #[msg("This redemption commitment has already been claimed")]
    AlreadyClaimed,
    #[msg("Claim submitted before the minimum decorrelation delay has elapsed")]
    ClaimTooEarly,
    #[msg("The program is currently paused by the federation")]
    ProgramPaused,
    #[msg("This lock would exceed the tier's maximum total locked amount")]
    TierCapExceeded,
    #[msg("The privacy pool's Merkle tree is full at this depth")]
    PoolTreeFull,
    #[msg("On-chain Poseidon hashing failed while updating the pool tree")]
    PoolTreeHashFailed,
    #[msg("The provided Merkle root is not a recent known root of this pool's tree")]
    UnknownMerkleRoot,
    #[msg("The zero-knowledge proof of pool membership did not verify")]
    InvalidPoolProof,
    #[msg("Relayer fee cannot exceed the tier's denomination")]
    FeeExceedsAmount,
    #[msg("This Zcash exit request has already been fulfilled")]
    AlreadyFulfilled,
    #[msg("Token account is not owned by the federation operator")]
    NotFederationAccount,
    #[msg("Tier limits must all be greater than zero (use u64::MAX for no practical limit)")]
    InvalidTierLimits,
    #[msg("This deposit would exceed the tier's deposit cap")]
    TierDepositCapReached,
    #[msg("This tier's withdrawal limit for the current window is reached; try again later")]
    TierWithdrawalLimitReached,
    #[msg("A spend exceeded the value deposited into this tier")]
    PoolAccountingMismatch,
    #[msg("Only the authority can unpause; the operator can only pause")]
    OnlyAuthorityCanUnpause,
    #[msg("Signer is not the proposed new authority")]
    NotPendingAuthority,
    #[msg("Only the program's upgrade authority can initialize the federation")]
    NotUpgradeAuthority,
    #[msg("The authority and operator must be different, non-default keys")]
    InvalidRoleKeys,
    #[msg("Signer is neither the federation authority nor the operator")]
    NotFederationRole,
    #[msg("The refund wallet must be the owner of the recipient token account")]
    RecipientOwnerMismatch,
    #[msg("The refund would leave the recipient wallet below the rent-exempt minimum")]
    RefundBelowRentExemption,
    #[msg("A shielded operation's encrypted payload must be exactly the fixed length")]
    PayloadLengthInvalid,
    #[msg("This shielded operation has already been settled")]
    OpAlreadySettled,
    #[msg("A settlement batch must pay out exactly what the operations it closes owe")]
    SettlementAmountMismatch,
    #[msg("A settlement batch mixes assets, or names an account that is not an operation record")]
    SettlementBatchInvalid,
    #[msg("This shielded operation already has its leaf in the tree")]
    OpLeafAlreadyInserted,
    #[msg("A shielded operation can't be settled before its leaf is in the tree")]
    OpLeafNotInserted,
    #[msg("A leaf batch must name one operation record of this tier per commitment, then its nullifier record")]
    LeafBatchInvalid,
    #[msg("A settlement must return each operation's rent to the relayer that paid it")]
    SettlementPayerMismatch,
    #[msg("The join-split proof is invalid for this root, amount, nullifiers and commitments")]
    InvalidJoinSplitProof,
    #[msg("A join-split's two output commitments must differ")]
    DuplicateOutputCommitment,
    #[msg("The relayer's fee can't exceed what the operation takes out of the pool")]
    FeeExceedsOwed,
    #[msg("This operation takes more out of the pool than the asset's limit allows")]
    OwedExceedsLimit,
    #[msg("A vault's share id can't be zero: zero is raw value")]
    InvalidVaultId,
    #[msg("A vault's range must have a lower tick below its upper")]
    InvalidVaultRange,
    #[msg("This vault has no shares outstanding, so there is nothing to redeem")]
    VaultHasNoShares,
    #[msg("The vault's share rate doesn't fit the range a proof can carry")]
    VaultRateOutOfRange,
    #[msg("A vault operation converts value to this vault's shares or back, and nothing else")]
    InvalidVaultConversion,
    #[msg("This vault's window is being netted; submit the operation in the next one")]
    VaultWindowSealed,
    #[msg("A vault's window must be sealed before its operations are closed or netted")]
    VaultWindowNotSealed,
    #[msg("Operations proved against this vault's current rate are still outstanding")]
    VaultOpsPending,
    #[msg("That net would lower the share price for the vault's existing holders")]
    VaultNetDilutes,
    #[msg("That net takes the vault's shares or value out of range")]
    VaultNetOutOfRange,
    #[msg("A closed operation must belong to this vault and carry the rate it was proved at")]
    VaultOpMismatch,
    #[msg("That isn't this vault's Orca pool, position or token account")]
    VaultPositionMismatch,
    #[msg("This vault already holds a position")]
    VaultPositionExists,
    #[msg("This vault holds no position yet")]
    VaultHasNoPosition,
    #[msg("The pool's price is outside the bounds this mark was sent with")]
    VaultPriceOutOfBounds,
    #[msg("That moves more between the pool and the vault than the netted windows owe")]
    VaultTransferExceedsNet,
    #[msg("That would leave the vault worth less than it was, beyond the slippage allowed")]
    VaultValueLost,
    #[msg("This vault's price oracle isn't configured, or that isn't its oracle's account")]
    VaultOracleInvalid,
    #[msg("The oracle's price is older than this vault allows")]
    VaultOracleStale,
    #[msg("The pool's price is too far from the oracle's to mark the vault at")]
    VaultPriceDeviatesFromOracle,
    // Appended, never inserted: clients match on these numbers.
    #[msg("A vault's withdrawal fee is at most 1% and its performance fee at most 20%, with a treasury to pay it to")]
    VaultFeeOutOfRange,
    #[msg("This note has already been spent")]
    NullifierAlreadySpent,
    #[msg("That isn't the nullifier bucket for this nullifier")]
    InvalidNullifierBucket,
    #[msg("A pool asset's deposit and withdrawal fees are at most 1%, with a treasury of its token to pay them to")]
    PoolFeeOutOfRange,
    #[msg("That isn't the deposit fee this asset charges on this amount")]
    DepositFeeMismatch,
    #[msg("That isn't this asset's fee treasury")]
    FeeTreasuryMismatch,
    #[msg("That payout doesn't open the operation's payout commitment")]
    PayoutCommitmentMismatch,
    #[msg("That payout is more than the operation owes after the relayer and withdrawal fees")]
    PayoutExceedsOwed,
    #[msg("The operator still has time to settle this operation")]
    SelfSettleTooEarly,
    #[msg("The operator's share must go to a token account of this asset owned by the operator")]
    OperatorAccountInvalid,
}
