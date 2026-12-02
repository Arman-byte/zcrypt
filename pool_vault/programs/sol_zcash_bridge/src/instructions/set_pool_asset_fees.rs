use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenAccount;

use crate::constants::{FEDERATION_SEED, SPL_POOL_ASSET_SEED};
use crate::errors::SolBridgeError;
use crate::state::{SolFederationConfig, SplPoolAsset, MAX_POOL_FEE_BPS};

#[derive(Accounts)]
#[instruction(asset_id: u8)]
pub struct SetPoolAssetFees<'info> {
    pub authority: Signer<'info>,

    #[account(seeds = [FEDERATION_SEED], bump = federation_config.bump, has_one = authority)]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        mut,
        seeds = [SPL_POOL_ASSET_SEED, &[asset_id]],
        bump = spl_pool_asset.bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    pub fee_treasury: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
}

pub fn handler(
    ctx: Context<SetPoolAssetFees>,
    _asset_id: u8,
    deposit_fee_bps: u16,
    withdraw_fee_bps: u16,
) -> Result<()> {
    require!(
        deposit_fee_bps <= MAX_POOL_FEE_BPS && withdraw_fee_bps <= MAX_POOL_FEE_BPS,
        SolBridgeError::PoolFeeOutOfRange
    );
    let asset = &mut ctx.accounts.spl_pool_asset;
    if let Some(treasury) = &ctx.accounts.fee_treasury {
        require_keys_eq!(treasury.mint, asset.mint, SolBridgeError::PoolFeeOutOfRange);
        asset.fee_treasury = treasury.key();
    }
    require!(
        deposit_fee_bps == 0 || asset.fee_treasury != Pubkey::default(),
        SolBridgeError::PoolFeeOutOfRange
    );

    asset.deposit_fee_bps = deposit_fee_bps;
    if withdraw_fee_bps != asset.withdraw_fee_bps {
        asset.prev_withdraw_fee_bps = if asset.limits.outstanding == 0 {
            withdraw_fee_bps
        } else {
            asset.withdraw_fee_bps
        };
        asset.withdraw_fee_changed_at = Clock::get()?.unix_timestamp;
        asset.withdraw_fee_bps = withdraw_fee_bps;
    }
    Ok(())
}
