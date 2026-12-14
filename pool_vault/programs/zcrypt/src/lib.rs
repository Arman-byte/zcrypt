use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod instructions;
pub mod joinsplit_proof;
pub mod joinsplit_typed_proof;
pub mod joinsplit_typed_verifying_key;
pub mod nullifier_set;
pub mod orca;
pub mod payout;
pub mod pyth;
pub mod pool_proof;
pub mod pool_tree;
pub mod pool_zero_hashes;
pub mod state;
pub mod tier_limits;

pub use instructions::*;
pub use payout::PayoutOpening;
pub use tier_limits::TierLimitsConfig;

declare_id!("5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4");

#[program]
pub mod zcrypt {
    use super::*;

    pub fn initialize_federation(
        ctx: Context<InitializeFederation>,
        authority: Pubkey,
        operator: Pubkey,
        compliance_viewing_pubkey: [u8; 32],
    ) -> Result<()> {
        instructions::initialize_federation::handler(ctx, authority, operator, compliance_viewing_pubkey)
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        instructions::set_paused::handler(ctx, paused)
    }

    /// Authority-only: replaces the operator key.
    pub fn set_operator(ctx: Context<SetOperator>, operator: Pubkey) -> Result<()> {
        instructions::set_operator::handler(ctx, operator)
    }

    /// Authority-only: proposes a new authority, which takes over only once it signs `accept_authority`.
    pub fn propose_authority(ctx: Context<ProposeAuthority>, new_authority: Pubkey) -> Result<()> {
        instructions::propose_authority::handler(ctx, new_authority)
    }

    /// Signed by the proposed authority to take the role.
    pub fn accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
        instructions::accept_authority::handler(ctx)
    }

    /// Stands up one ASSET of the shielded pool — mint, vault and tree.
    pub fn create_spl_pool_asset(
        ctx: Context<CreateSplPoolAsset>,
        asset_id: u8,
        limits: TierLimitsConfig,
    ) -> Result<()> {
        instructions::create_spl_pool_asset::handler(ctx, asset_id, limits)
    }

    pub fn set_pool_asset_fees(
        ctx: Context<SetPoolAssetFees>,
        asset_id: u8,
        deposit_fee_bps: u16,
        withdraw_fee_bps: u16,
    ) -> Result<()> {
        instructions::set_pool_asset_fees::handler(ctx, asset_id, deposit_fee_bps, withdraw_fee_bps)
    }

    /// Shields tokens into an asset's pool as notes of hidden value.
    #[allow(clippy::too_many_arguments)]
    pub fn pool_deposit_asset(
        ctx: Context<PoolDepositAsset>,
        asset_id: u8,
        root: [u8; 32],
        nullifiers: [[u8; 32]; 2],
        commitments: [[u8; 32]; 2],
        notes: [[u8; 56]; 2],
        amount: u64,
        fee: u64,
        proof_a: [u8; 64],
        proof_b: [u8; 128],
        proof_c: [u8; 64],
    ) -> Result<()> {
        instructions::pool_deposit_asset::handler(
            ctx, asset_id, root, nullifiers, commitments, notes, amount, fee, proof_a, proof_b, proof_c,
        )
    }

    pub fn create_liquidity_vault(
        ctx: Context<CreateLiquidityVault>,
        vault_id: u8,
        venue: u8,
        market: Pubkey,
        tick_lower: i32,
        tick_upper: i32,
    ) -> Result<()> {
        instructions::liquidity_vault::create_handler(ctx, vault_id, venue, market, tick_lower, tick_upper)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn shielded_vault_op(
        ctx: Context<ShieldedVaultOp>,
        vault_id: u8,
        root: [u8; 32],
        nullifiers: [[u8; 32]; 2],
        commitments: [[u8; 32]; 2],
        notes: [[u8; 56]; 2],
        in_type: u8,
        out_type: u8,
        amount_digest: [u8; 32],
        proof_a: [u8; 64],
        proof_b: [u8; 128],
        proof_c: [u8; 64],
        ephemeral_pubkey: [u8; 32],
        iv: [u8; 12],
        ciphertext: [u8; 208],
        tag: [u8; 16],
    ) -> Result<()> {
        instructions::shielded_vault_op::handler(
            ctx, vault_id, root, nullifiers, commitments, notes, in_type, out_type, amount_digest,
            proof_a, proof_b, proof_c, ephemeral_pubkey, iv, ciphertext, tag,
        )
    }

    pub fn mark_liquidity_vault(
        ctx: Context<MarkLiquidityVault>,
        min_sqrt_price: u128,
        max_sqrt_price: u128,
    ) -> Result<()> {
        instructions::vault_position::mark_handler(ctx, min_sqrt_price, max_sqrt_price)
    }

    pub fn set_vault_oracle(
        ctx: Context<SetVaultOracle>,
        feed_a: [u8; 32],
        feed_b: [u8; 32],
        max_age_secs: u32,
        max_deviation_bps: u16,
        max_confidence_bps: u16,
    ) -> Result<()> {
        instructions::liquidity_vault::set_oracle_handler(
            ctx,
            feed_a,
            feed_b,
            max_age_secs,
            max_deviation_bps,
            max_confidence_bps,
        )
    }

    pub fn set_vault_fees(
        ctx: Context<SetVaultFees>,
        withdraw_fee_bps: u16,
        performance_fee_bps: u16,
        treasury: Pubkey,
    ) -> Result<()> {
        instructions::liquidity_vault::set_fees_handler(ctx, withdraw_fee_bps, performance_fee_bps, treasury)
    }

    pub fn claim_protocol_fees(ctx: Context<ClaimProtocolFees>) -> Result<()> {
        instructions::vault_position::claim_protocol_fees_handler(ctx)
    }

    /// Operator-only: opens the vault's one Orca position, on its market and range, owned by the vault PDA.
    pub fn open_vault_position(ctx: Context<OpenVaultPosition>) -> Result<()> {
        instructions::vault_position::open_handler(ctx)
    }

    /// Operator-only: moves netted allocations from the pool into the vault.
    pub fn vault_pull(ctx: Context<VaultTransfer>, amount: u64) -> Result<()> {
        instructions::vault_position::pull_handler(ctx, amount)
    }

    /// Operator-only: moves netted redemptions from the vault back to the pool.
    pub fn vault_push(ctx: Context<VaultTransfer>, amount: u64) -> Result<()> {
        instructions::vault_position::push_handler(ctx, amount)
    }

    pub fn vault_swap<'info>(
        ctx: Context<'_, '_, 'info, 'info, VaultPositionOp<'info>>,
        amount: u64,
        min_out: u64,
        sqrt_price_limit: u128,
        a_to_b: bool,
    ) -> Result<()> {
        instructions::vault_position::swap_handler(ctx, amount, min_out, sqrt_price_limit, a_to_b)
    }

    /// Operator-only: puts the vault's loose tokens into its position.
    pub fn vault_increase_liquidity(
        ctx: Context<VaultPositionOp>,
        liquidity: u128,
        max_a: u64,
        max_b: u64,
    ) -> Result<()> {
        instructions::vault_position::increase_handler(ctx, liquidity, max_a, max_b)
    }

    /// Operator-only: takes liquidity out into the vault's loose balances, collecting fees alongside.
    pub fn vault_decrease_liquidity(
        ctx: Context<VaultPositionOp>,
        liquidity: u128,
        min_a: u64,
        min_b: u64,
    ) -> Result<()> {
        instructions::vault_position::decrease_handler(ctx, liquidity, min_a, min_b)
    }

    /// Operator-only: credits and collects the position's fees.
    pub fn vault_collect_fees(ctx: Context<VaultPositionOp>) -> Result<()> {
        instructions::vault_position::collect_handler(ctx)
    }

    /// Operator-only: stops a vault accepting operations so its window can be netted.
    pub fn seal_vault_window(ctx: Context<VaultWindow>) -> Result<()> {
        instructions::liquidity_vault::seal_handler(ctx)
    }

    /// Operator-only: closes a sealed window's operation records, returning their rent.
    pub fn close_vault_ops<'info>(ctx: Context<'_, '_, 'info, 'info, VaultWindow<'info>>) -> Result<()> {
        instructions::liquidity_vault::close_ops_handler(ctx)
    }

    /// Operator-only: applies a closed window's net and reopens the vault.
    pub fn net_vault_window(ctx: Context<VaultWindow>, net_value: i64, net_shares: i64) -> Result<()> {
        instructions::liquidity_vault::net_handler(ctx, net_value, net_shares)
    }

    /// Operator-only: pays each operation exactly what its payout commitment names, and the rest to
    /// the operator.
    pub fn settle_join_split_batch<'info>(
        ctx: Context<'_, '_, 'info, 'info, SettleJoinSplitBatch<'info>>,
        asset_id: u8,
        op_count: u8,
        openings: Vec<PayoutOpening>,
    ) -> Result<()> {
        instructions::settle_join_split_batch::handler(ctx, asset_id, op_count, openings)
    }

    /// Settles a withdrawal the operator has left for a day, paying what its commitment names.
    pub fn self_settle_join_split(
        ctx: Context<SelfSettleJoinSplit>,
        asset_id: u8,
        opening: PayoutOpening,
    ) -> Result<()> {
        instructions::self_settle_join_split::handler(ctx, asset_id, opening)
    }

    /// Spends two hidden-value notes and creates two more.
    #[allow(clippy::too_many_arguments)]
    pub fn shielded_join_split(
        ctx: Context<ShieldedJoinSplit>,
        asset_id: u8,
        root: [u8; 32],
        nullifiers: [[u8; 32]; 2],
        commitments: [[u8; 32]; 2],
        notes: [[u8; 56]; 2],
        owed: u64,
        fee: u64,
        proof_a: [u8; 64],
        proof_b: [u8; 128],
        proof_c: [u8; 64],
        ephemeral_pubkey: [u8; 32],
        iv: [u8; 12],
        ciphertext: [u8; 208],
        tag: [u8; 16],
        payout_commitment: [u8; 32],
    ) -> Result<()> {
        instructions::shielded_join_split::handler(
            ctx, asset_id, root, nullifiers, commitments, notes, owed, fee, proof_a, proof_b, proof_c,
            ephemeral_pubkey, iv, ciphertext, tag, payout_commitment,
        )
    }
}
