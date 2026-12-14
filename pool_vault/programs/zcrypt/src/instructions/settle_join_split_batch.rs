use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::constants::{FEDERATION_SEED, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_VAULT_SEED};
use crate::errors::ZcryptError;
use crate::payout::{self, PayoutOpening};
use crate::state::{JoinSplitOpRecord, SolFederationConfig, SplPoolAsset};

#[derive(Accounts)]
#[instruction(asset_id: u8)]
pub struct SettleJoinSplitBatch<'info> {
    #[account(
        mut,
        address = federation_config.operator @ ZcryptError::NotFederationRole,
    )]
    pub operator: Signer<'info>,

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

    /// Takes what the operations owe beyond their committed payouts.
    #[account(
        mut,
        constraint = operator_token.mint == spl_pool_asset.mint @ ZcryptError::OperatorAccountInvalid,
        constraint = operator_token.owner == federation_config.operator @ ZcryptError::OperatorAccountInvalid,
    )]
    pub operator_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

/// Remaining accounts: `op_count` operation records, then the relayer that paid each one's rent,
/// then one token account per opening (ignored, and conventionally the operator's own, for an
/// opening that pays no wallet). Each record is paid exactly what its payout commitment names.
pub fn handler<'info>(
    ctx: Context<'_, '_, 'info, 'info, SettleJoinSplitBatch<'info>>,
    asset_id: u8,
    op_count: u8,
    openings: Vec<PayoutOpening>,
) -> Result<()> {
    let op_count = op_count as usize;
    require!(
        op_count > 0 && openings.len() == op_count && ctx.remaining_accounts.len() == op_count * 3,
        ZcryptError::SettlementBatchInvalid
    );
    let accounts = ctx.remaining_accounts;
    let (records, rest) = accounts.split_at(op_count);
    let (payers, recipients) = rest.split_at(op_count);

    let mut owed_total: u64 = 0;
    let mut paid_total: u64 = 0;
    for i in 0..op_count {
        let record: Account<JoinSplitOpRecord> =
            Account::try_from(&records[i]).map_err(|_| error!(ZcryptError::SettlementBatchInvalid))?;
        require!(record.asset_id == asset_id, ZcryptError::SettlementBatchInvalid);
        require_keys_eq!(*payers[i].key, record.payer, ZcryptError::SettlementPayerMismatch);

        let amount = payout::open(&record, &ctx.accounts.spl_pool_asset, &openings[i])?;
        owed_total = owed_total
            .checked_add(record.owed)
            .ok_or_else(|| error!(ZcryptError::SettlementAmountMismatch))?;
        if amount > 0 {
            pay(&ctx, asset_id, &recipients[i], &openings[i].recipient, amount)?;
            paid_total += amount;
        }
        record.close(payers[i].clone())?;
    }

    // `open` bounds each payout by its own `owed`, so this can't underflow.
    let operator_share = owed_total - paid_total;
    if operator_share > 0 {
        transfer_from_pool(
            &ctx.accounts.token_program,
            &ctx.accounts.pool_token_vault,
            &ctx.accounts.mint,
            &ctx.accounts.spl_pool_asset,
            &ctx.accounts.operator_token.to_account_info(),
            asset_id,
            operator_share,
        )?;
    }
    Ok(())
}

fn pay<'info>(
    ctx: &Context<'_, '_, 'info, 'info, SettleJoinSplitBatch<'info>>,
    asset_id: u8,
    info: &'info AccountInfo<'info>,
    owner: &Pubkey,
    amount: u64,
) -> Result<()> {
    let recipient: InterfaceAccount<TokenAccount> =
        InterfaceAccount::try_from(info).map_err(|_| error!(ZcryptError::SettlementBatchInvalid))?;
    require!(
        recipient.mint == ctx.accounts.spl_pool_asset.mint && recipient.owner == *owner,
        ZcryptError::RecipientOwnerMismatch
    );
    transfer_from_pool(
        &ctx.accounts.token_program,
        &ctx.accounts.pool_token_vault,
        &ctx.accounts.mint,
        &ctx.accounts.spl_pool_asset,
        info,
        asset_id,
        amount,
    )
}

pub(crate) fn transfer_from_pool<'info>(
    token_program: &Interface<'info, TokenInterface>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    asset: &Account<'info, SplPoolAsset>,
    to: &AccountInfo<'info>,
    asset_id: u8,
    amount: u64,
) -> Result<()> {
    // Value that is owed is value that leaves.
    require_keys_neq!(*to.key, vault.key(), ZcryptError::SettlementBatchInvalid);
    let asset_id_bytes = [asset_id];
    let asset_seeds: &[&[u8]] = &[SPL_POOL_ASSET_SEED, &asset_id_bytes, &[asset.bump]];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            TransferChecked {
                from: vault.to_account_info(),
                mint: mint.to_account_info(),
                to: to.clone(),
                authority: asset.to_account_info(),
            },
            &[asset_seeds],
        ),
        amount,
        mint.decimals,
    )
}
