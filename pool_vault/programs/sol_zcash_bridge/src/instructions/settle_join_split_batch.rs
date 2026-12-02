use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::constants::{FEDERATION_SEED, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_VAULT_SEED};
use crate::errors::SolBridgeError;
use crate::state::{JoinSplitOpRecord, SolFederationConfig, SplPoolAsset};

#[derive(Accounts)]
#[instruction(asset_id: u8)]
pub struct SettleJoinSplitBatch<'info> {
    #[account(
        mut,
        address = federation_config.operator @ SolBridgeError::NotFederationRole,
    )]
    pub operator: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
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

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler<'info>(
    ctx: Context<'_, '_, 'info, 'info, SettleJoinSplitBatch<'info>>,
    asset_id: u8,
    op_count: u8,
    payouts: Vec<u64>,
) -> Result<()> {
    let op_count = op_count as usize;
    require!(
        op_count > 0 && ctx.remaining_accounts.len() == op_count * 2 + payouts.len(),
        SolBridgeError::SettlementBatchInvalid
    );

    // What the operations being closed owe.
    let mut owed: u64 = 0;
    for (info, payer) in ctx.remaining_accounts[..op_count]
        .iter()
        .zip(&ctx.remaining_accounts[op_count..op_count * 2])
    {
        let record: Account<JoinSplitOpRecord> =
            Account::try_from(info).map_err(|_| error!(SolBridgeError::SettlementBatchInvalid))?;
        require!(record.asset_id == asset_id, SolBridgeError::SettlementBatchInvalid);
        owed = owed
            .checked_add(record.owed)
            .ok_or_else(|| error!(SolBridgeError::SettlementAmountMismatch))?;
        require_keys_eq!(*payer.key, record.payer, SolBridgeError::SettlementPayerMismatch);
        record.close(payer.clone())?;
    }

    let total: u64 = payouts
        .iter()
        .try_fold(0u64, |sum, value| sum.checked_add(*value))
        .ok_or_else(|| error!(SolBridgeError::SettlementAmountMismatch))?;
    require!(total == owed, SolBridgeError::SettlementAmountMismatch);

    let asset_id_bytes = [asset_id];
    let asset_bump = ctx.accounts.spl_pool_asset.bump;
    let asset_seeds: &[&[u8]] = &[SPL_POOL_ASSET_SEED, &asset_id_bytes, &[asset_bump]];
    let decimals = ctx.accounts.mint.decimals;
    let vault_key = ctx.accounts.pool_token_vault.key();

    for (info, value) in ctx.remaining_accounts[op_count * 2..].iter().zip(payouts.iter()) {
        if *value == 0 {
            continue;
        }
        // Value that is owed is value that leaves.
        require_keys_neq!(*info.key, vault_key, SolBridgeError::SettlementBatchInvalid);
        let recipient: InterfaceAccount<TokenAccount> =
            InterfaceAccount::try_from(info).map_err(|_| error!(SolBridgeError::SettlementBatchInvalid))?;
        require!(
            recipient.mint == ctx.accounts.spl_pool_asset.mint,
            SolBridgeError::SettlementBatchInvalid
        );
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.pool_token_vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: info.clone(),
                    authority: ctx.accounts.spl_pool_asset.to_account_info(),
                },
                &[asset_seeds],
            ),
            *value,
            decimals,
        )?;
    }

    Ok(())
}
