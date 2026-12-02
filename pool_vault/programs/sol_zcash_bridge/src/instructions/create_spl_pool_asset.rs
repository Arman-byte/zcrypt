use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::constants::{FEDERATION_SEED, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_VAULT_SEED, SPL_POOL_ASSET_TREE_SEED};
use crate::pool_tree::init_empty_asset;
use crate::state::{PoolAssetTree, SolFederationConfig, SplPoolAsset};
use crate::tier_limits::{TierLimits, TierLimitsConfig};

#[derive(Accounts)]
#[instruction(asset_id: u8)]
pub struct CreateSplPoolAsset<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        has_one = authority,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    pub authority: Signer<'info>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        init,
        payer = payer,
        space = SplPoolAsset::SPACE,
        seeds = [SPL_POOL_ASSET_SEED, &[asset_id]],
        bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(
        init,
        payer = payer,
        space = PoolAssetTree::SPACE,
        seeds = [SPL_POOL_ASSET_TREE_SEED, &[asset_id]],
        bump,
    )]
    pub pool_asset_tree: Box<Account<'info, PoolAssetTree>>,

    #[account(
        init,
        payer = payer,
        token::mint = mint,
        token::authority = spl_pool_asset,
        token::token_program = token_program,
        seeds = [SPL_POOL_ASSET_VAULT_SEED, &[asset_id]],
        bump,
    )]
    pub pool_token_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<CreateSplPoolAsset>, asset_id: u8, limits: TierLimitsConfig) -> Result<()> {
    let asset = &mut ctx.accounts.spl_pool_asset;
    asset.asset_id = asset_id;
    asset.mint = ctx.accounts.mint.key();
    asset.limits = TierLimits::new(limits)?;
    asset.bump = ctx.bumps.spl_pool_asset;
    // No fees until the authority sets them (`set_pool_asset_fees`).
    asset.deposit_fee_bps = 0;
    asset.withdraw_fee_bps = 0;
    asset.prev_withdraw_fee_bps = 0;
    asset.withdraw_fee_changed_at = 0;
    asset.fee_treasury = Pubkey::default();

    init_empty_asset(&mut ctx.accounts.pool_asset_tree, asset_id, ctx.bumps.pool_asset_tree);
    Ok(())
}
