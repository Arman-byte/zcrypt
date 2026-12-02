use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;

use crate::constants::{FEDERATION_SEED, LIQUIDITY_VAULT_SEED, NOTE_TYPE_VALUE, SPL_POOL_ASSET_SEED};
use crate::errors::SolBridgeError;
use crate::state::{LiquidityVault, SolFederationConfig, SplPoolAsset, VaultOpRecord};

/// Stands up one liquidity vault: a market, a range, and the share type that claims it.
#[derive(Accounts)]
#[instruction(vault_id: u8)]
pub struct CreateLiquidityVault<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        has_one = authority,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    pub authority: Signer<'info>,

    /// The pool asset this vault draws on.
    #[account(
        seeds = [SPL_POOL_ASSET_SEED, &[spl_pool_asset.asset_id]],
        bump = spl_pool_asset.bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(
        init,
        payer = payer,
        space = LiquidityVault::SPACE,
        seeds = [LIQUIDITY_VAULT_SEED, &[vault_id]],
        bump,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    pub system_program: Program<'info, System>,
}

pub fn create_handler(
    ctx: Context<CreateLiquidityVault>,
    vault_id: u8,
    venue: u8,
    market: Pubkey,
    tick_lower: i32,
    tick_upper: i32,
) -> Result<()> {
    // Zero is raw value.
    require!(vault_id != NOTE_TYPE_VALUE, SolBridgeError::InvalidVaultId);
    require!(tick_lower < tick_upper, SolBridgeError::InvalidVaultRange);

    let vault = &mut ctx.accounts.liquidity_vault;
    vault.vault_id = vault_id;
    vault.asset_id = ctx.accounts.spl_pool_asset.asset_id;
    vault.venue = venue;
    vault.market = market;
    vault.tick_lower = tick_lower;
    vault.tick_upper = tick_upper;
    // An empty vault mints one share per unit of value — see `LiquidityVault::allocate_rate`.
    vault.total_shares = 0;
    vault.deployed = 0;
    vault.valued_at = Clock::get()?.unix_timestamp;
    vault.pending_ops = 0;
    vault.sealed = false;
    vault.window = 0;
    vault.bump = ctx.bumps.liquidity_vault;
    vault.position = Pubkey::default();
    vault.position_mint = Pubkey::default();
    vault.undeployed = 0;
    vault.owed_to_pool = 0;
    vault.marked_sqrt_price = 0;
    vault.asset_is_a = false;
    vault.oracle_feed_a = [0; 32];
    vault.oracle_feed_b = [0; 32];
    vault.oracle_max_age_secs = 0;
    vault.oracle_max_deviation_bps = 0;
    vault.oracle_max_confidence_bps = 0;
    vault.decimals_a = 0;
    vault.decimals_b = 0;
    // No fees until the authority sets them (set_vault_fees).
    vault.withdraw_fee_bps = 0;
    vault.performance_fee_bps = 0;
    vault.treasury = Pubkey::default();
    vault.fee_seen_a = 0;
    vault.fee_seen_b = 0;
    vault.protocol_fee_a = 0;
    vault.protocol_fee_b = 0;
    Ok(())
}

#[derive(Accounts)]
pub struct SetVaultOracle<'info> {
    pub authority: Signer<'info>,

    #[account(seeds = [FEDERATION_SEED], bump = federation_config.bump, has_one = authority)]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,
}

/// Deviation above this is no check at all; confidence above it is a price nobody should mark on.
pub const MAX_ORACLE_DEVIATION_BPS: u16 = 500;
pub const MAX_ORACLE_CONFIDENCE_BPS: u16 = 200;

pub fn set_oracle_handler(
    ctx: Context<SetVaultOracle>,
    feed_a: [u8; 32],
    feed_b: [u8; 32],
    max_age_secs: u32,
    max_deviation_bps: u16,
    max_confidence_bps: u16,
) -> Result<()> {
    require!(
        feed_a != [0; 32] && feed_b != [0; 32] && feed_a != feed_b,
        SolBridgeError::VaultOracleInvalid
    );
    require!(
        max_age_secs > 0
            && (1..=MAX_ORACLE_DEVIATION_BPS).contains(&max_deviation_bps)
            && (1..=MAX_ORACLE_CONFIDENCE_BPS).contains(&max_confidence_bps),
        SolBridgeError::VaultOracleInvalid
    );
    let vault = &mut ctx.accounts.liquidity_vault;
    vault.oracle_feed_a = feed_a;
    vault.oracle_feed_b = feed_b;
    vault.oracle_max_age_secs = max_age_secs;
    vault.oracle_max_deviation_bps = max_deviation_bps;
    vault.oracle_max_confidence_bps = max_confidence_bps;
    Ok(())
}

#[derive(Accounts)]
pub struct SetVaultFees<'info> {
    pub authority: Signer<'info>,

    #[account(seeds = [FEDERATION_SEED], bump = federation_config.bump, has_one = authority)]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,
}

pub fn set_fees_handler(
    ctx: Context<SetVaultFees>,
    withdraw_fee_bps: u16,
    performance_fee_bps: u16,
    treasury: Pubkey,
) -> Result<()> {
    require!(
        withdraw_fee_bps <= crate::state::MAX_WITHDRAW_FEE_BPS
            && performance_fee_bps <= crate::state::MAX_PERFORMANCE_FEE_BPS,
        SolBridgeError::VaultFeeOutOfRange
    );
    require!(performance_fee_bps == 0 || treasury != Pubkey::default(), SolBridgeError::VaultFeeOutOfRange);
    let vault = &mut ctx.accounts.liquidity_vault;
    vault.withdraw_fee_bps = withdraw_fee_bps;
    vault.performance_fee_bps = performance_fee_bps;
    vault.treasury = treasury;
    Ok(())
}

/// The accounts every window instruction shares: the operator, and the vault it is netting.
#[derive(Accounts)]
pub struct VaultWindow<'info> {
    #[account(mut, address = federation_config.operator @ SolBridgeError::NotFederationRole)]
    pub operator: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,
}

pub fn seal_handler(ctx: Context<VaultWindow>) -> Result<()> {
    let vault = &mut ctx.accounts.liquidity_vault;
    require!(!vault.sealed, SolBridgeError::VaultWindowSealed);
    vault.sealed = true;
    vault.netted = false;
    Ok(())
}

pub fn close_ops_handler<'info>(ctx: Context<'_, '_, 'info, 'info, VaultWindow<'info>>) -> Result<()> {
    let vault = &mut ctx.accounts.liquidity_vault;
    require!(vault.sealed, SolBridgeError::VaultWindowNotSealed);
    let accounts = ctx.remaining_accounts;
    require!(
        !accounts.is_empty() && accounts.len() % 2 == 0,
        SolBridgeError::VaultOpMismatch
    );
    let count = accounts.len() / 2;
    for (info, payer) in accounts[..count].iter().zip(&accounts[count..]) {
        let record: Account<VaultOpRecord> =
            Account::try_from(info).map_err(|_| error!(SolBridgeError::VaultOpMismatch))?;
        require!(record.vault_id == vault.vault_id, SolBridgeError::VaultOpMismatch);
        require!(
            record.rate == vault.rate_for(record.in_type, record.out_type)?,
            SolBridgeError::VaultOpMismatch
        );
        require_keys_eq!(*payer.key, record.payer, SolBridgeError::SettlementPayerMismatch);
        record.close(payer.clone())?;
    }
    vault.pending_ops = vault
        .pending_ops
        .checked_sub(count as u32)
        .ok_or_else(|| error!(SolBridgeError::VaultOpMismatch))?;
    Ok(())
}

/// Emitted when a window is netted.
#[event]
pub struct VaultWindowNetted {
    pub vault_id: u8,
    pub window: u32,
    pub net_value: i64,
    pub net_shares: i64,
    pub total_shares: u64,
    pub deployed: u64,
}

/// Applies a sealed, fully-closed window's net.
pub fn net_handler(ctx: Context<VaultWindow>, net_value: i64, net_shares: i64) -> Result<()> {
    let vault = &mut ctx.accounts.liquidity_vault;
    require!(vault.sealed, SolBridgeError::VaultWindowNotSealed);
    require!(vault.pending_ops == 0, SolBridgeError::VaultOpsPending);
    require!(!vault.netted, SolBridgeError::VaultWindowSealed);
    vault.apply_net(net_value, net_shares)?;
    vault.record_net_movement(net_value)?;
    // Refuse a net that leaves a pair no proof could use, rather than stranding every holder behind it.
    if vault.total_shares > 0 {
        let _ = vault.redeem_rate()?;
    }
    let _ = vault.allocate_rate()?;
    vault.window = vault.window.wrapping_add(1);
    vault.netted = true;
    emit!(VaultWindowNetted {
        vault_id: vault.vault_id,
        window: vault.window,
        net_value,
        net_shares,
        total_shares: vault.total_shares,
        deployed: vault.deployed,
    });
    Ok(())
}
