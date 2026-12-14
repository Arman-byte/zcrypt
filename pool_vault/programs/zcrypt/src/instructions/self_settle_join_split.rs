use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::constants::{
    FEDERATION_SEED, JOIN_SPLIT_OP_SEED, SELF_SETTLE_DELAY_SECS, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_VAULT_SEED,
};
use crate::errors::ZcryptError;
use crate::instructions::settle_join_split_batch::transfer_from_pool;
use crate::payout::{self, PayoutOpening};
use crate::state::{JoinSplitOpRecord, SolFederationConfig, SplPoolAsset};

/// Settles one withdrawal the operator has left unsettled for `SELF_SETTLE_DELAY_SECS`. Anyone may
/// send it, but only someone who can open the payout commitment, which is the withdrawal's owner
/// (or the operator), and it pays exactly what the commitment names.
#[derive(Accounts)]
#[instruction(asset_id: u8)]
pub struct SelfSettleJoinSplit<'info> {
    pub caller: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ ZcryptError::ProgramPaused,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        seeds = [SPL_POOL_ASSET_SEED, &[asset_id]],
        bump = spl_pool_asset.bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(address = spl_pool_asset.mint)]
    pub mint: InterfaceAccount<'info, Mint>,

    #[account(mut, seeds = [SPL_POOL_ASSET_VAULT_SEED, &[asset_id]], bump)]
    pub pool_token_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        seeds = [JOIN_SPLIT_OP_SEED, &join_split_op_record.nullifier_hash],
        bump = join_split_op_record.bump,
        constraint = join_split_op_record.asset_id == asset_id @ ZcryptError::SettlementBatchInvalid,
        close = payer,
    )]
    pub join_split_op_record: Box<Account<'info, JoinSplitOpRecord>>,

    /// CHECK: the relayer that fronted the record's rent, which gets it back.
    #[account(mut, address = join_split_op_record.payer @ ZcryptError::SettlementPayerMismatch)]
    pub payer: UncheckedAccount<'info>,

    #[account(mut, constraint = recipient_token.mint == spl_pool_asset.mint @ ZcryptError::RecipientOwnerMismatch)]
    pub recipient_token: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        constraint = operator_token.mint == spl_pool_asset.mint @ ZcryptError::OperatorAccountInvalid,
        constraint = operator_token.owner == federation_config.operator @ ZcryptError::OperatorAccountInvalid,
    )]
    pub operator_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler(ctx: Context<SelfSettleJoinSplit>, asset_id: u8, opening: PayoutOpening) -> Result<()> {
    let record = &ctx.accounts.join_split_op_record;
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= record.created_at.saturating_add(SELF_SETTLE_DELAY_SECS),
        ZcryptError::SelfSettleTooEarly
    );
    // Only a withdrawal pays a wallet; anything else is the operator's to settle.
    require!(opening.recipient != Pubkey::default(), ZcryptError::PayoutCommitmentMismatch);
    let amount = payout::open(record, &ctx.accounts.spl_pool_asset, &opening)?;
    require_keys_eq!(ctx.accounts.recipient_token.owner, opening.recipient, ZcryptError::RecipientOwnerMismatch);

    let owed = record.owed;
    if amount > 0 {
        transfer_from_pool(
            &ctx.accounts.token_program,
            &ctx.accounts.pool_token_vault,
            &ctx.accounts.mint,
            &ctx.accounts.spl_pool_asset,
            &ctx.accounts.recipient_token.to_account_info(),
            asset_id,
            amount,
        )?;
    }
    if owed > amount {
        transfer_from_pool(
            &ctx.accounts.token_program,
            &ctx.accounts.pool_token_vault,
            &ctx.accounts.mint,
            &ctx.accounts.spl_pool_asset,
            &ctx.accounts.operator_token.to_account_info(),
            asset_id,
            owed - amount,
        )?;
    }
    Ok(())
}
