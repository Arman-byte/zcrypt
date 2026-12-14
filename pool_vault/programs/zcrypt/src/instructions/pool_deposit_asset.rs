use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface, TransferChecked, transfer_checked};

use crate::constants::{
    FEDERATION_SEED, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_TREE_SEED,
    SPL_POOL_ASSET_VAULT_SEED,
};
use crate::errors::ZcryptError;
use crate::nullifier_set::spend_nullifiers;
use crate::join_split::{Commitments, NoteCiphertexts, Nullifiers, check_shape, note_ciphertexts_hash, insert_outputs};
use crate::joinsplit_proof::join_split_ext_data_hash;
use crate::joinsplit_typed_proof::verify_value_join_split_proof;
use crate::state::{PoolAssetTree, SolFederationConfig, SplPoolAsset};

#[derive(Accounts)]
#[instruction(asset_id: u8, root: [u8; 32], nullifiers: [[u8; 32]; 2])]
#[event_cpi]
pub struct PoolDepositAsset<'info> {
    #[account(mut)]
    pub depositor: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ ZcryptError::ProgramPaused,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        mut,
        seeds = [SPL_POOL_ASSET_SEED, &[asset_id]],
        bump = spl_pool_asset.bump,
        has_one = mint,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(
        mut,
        seeds = [SPL_POOL_ASSET_TREE_SEED, &[asset_id]],
        bump = pool_asset_tree.bump,
    )]
    pub pool_asset_tree: Box<Account<'info, PoolAssetTree>>,

    pub mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut, token::mint = mint, token::authority = depositor)]
    pub depositor_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        seeds = [SPL_POOL_ASSET_VAULT_SEED, &[asset_id]],
        bump,
        token::mint = mint,
        token::authority = spl_pool_asset,
    )]
    pub pool_token_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: checked against the nullifier in `spend_nullifiers`.
    #[account(mut)]
    pub nullifier_bucket_0: UncheckedAccount<'info>,

    /// CHECK: checked against the nullifier in `spend_nullifiers`.
    #[account(mut)]
    pub nullifier_bucket_1: UncheckedAccount<'info>,

    /// Where the deposit fee goes: the asset's `fee_treasury`.
    #[account(mut)]
    pub fee_treasury: Option<Box<InterfaceAccount<'info, TokenAccount>>>,

    /// Who pays the rent the nullifier buckets grow by, when not the depositor.
    #[account(mut)]
    pub payer: Option<Signer<'info>>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[allow(clippy::too_many_arguments)]
pub fn handler(
    ctx: Context<PoolDepositAsset>,
    asset_id: u8,
    root: [u8; 32],
    nullifiers: Nullifiers,
    commitments: Commitments,
    notes: NoteCiphertexts,
    amount: u64,
    fee: u64,
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
) -> Result<()> {
    let required = ctx.accounts.spl_pool_asset.deposit_fee(
        amount,
        &ctx.accounts.depositor.key(),
        &ctx.accounts.federation_config.operator,
    );
    require!(fee == required, ZcryptError::DepositFeeMismatch);
    let value = amount - fee;
    require!(value > 0, ZcryptError::InvalidDenomination);
    check_shape(&ctx.accounts.pool_asset_tree, &root, &commitments)?;

    let public_amount = {
        let mut bytes = [0u8; 32];
        bytes[24..32].copy_from_slice(&value.to_be_bytes());
        bytes
    };

    let ext = join_split_ext_data_hash(
        asset_id,
        &ctx.accounts.depositor.key(),
        0,
        &[0u8; 32],
        &note_ciphertexts_hash(&notes),
        // A deposit pays no one.
        &[0u8; 32],
    );
    verify_value_join_split_proof(
        root,
        public_amount,
        ext,
        &nullifiers,
        &commitments,
        &proof_a,
        &proof_b,
        &proof_c,
    )?;

    ctx.accounts.spl_pool_asset.limits.record_deposit(value)?;

    transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.depositor_token_account.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.pool_token_vault.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        value,
        ctx.accounts.mint.decimals,
    )?;

    if fee > 0 {
        let treasury = ctx
            .accounts
            .fee_treasury
            .as_ref()
            .ok_or_else(|| error!(ZcryptError::FeeTreasuryMismatch))?;
        require_keys_eq!(
            treasury.key(),
            ctx.accounts.spl_pool_asset.fee_treasury,
            ZcryptError::FeeTreasuryMismatch
        );
        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.depositor_token_account.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: treasury.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            fee,
            ctx.accounts.mint.decimals,
        )?;
    }

    spend_nullifiers(
        [
            &ctx.accounts.nullifier_bucket_0.to_account_info(),
            &ctx.accounts.nullifier_bucket_1.to_account_info(),
        ],
        &nullifiers,
        &ctx.accounts
            .payer
            .as_ref()
            .map_or_else(|| ctx.accounts.depositor.to_account_info(), |payer| payer.to_account_info()),
        &ctx.accounts.system_program.to_account_info(),
    )?;
    let outputs = insert_outputs(
        &mut ctx.accounts.pool_asset_tree,
        &nullifiers,
        &commitments,
        &notes,
        asset_id,
    )?;
    emit_cpi!(outputs);
    Ok(())
}
