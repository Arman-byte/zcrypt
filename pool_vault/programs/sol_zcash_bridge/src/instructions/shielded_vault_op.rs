use anchor_lang::prelude::*;

use crate::constants::{
    AEAD_IV_LEN, AEAD_TAG_LEN, FEDERATION_SEED,
    JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN, LIQUIDITY_VAULT_SEED, SPL_POOL_ASSET_SEED,
    SPL_POOL_ASSET_TREE_SEED, VAULT_OP_EXT_DOMAIN, VAULT_OP_SEED, X25519_PUBKEY_LEN,
};
use crate::errors::SolBridgeError;
use crate::nullifier_set::spend_nullifiers;
use crate::join_split::{Commitments, NoteCiphertexts, Nullifiers, check_shape, note_ciphertexts_hash, payload_hash, insert_outputs};
use crate::joinsplit_typed_proof::verify_typed_join_split_proof;
use crate::pool_proof::ext_data_hash;
use crate::state::{
    LiquidityVault, PoolAssetTree, SolFederationConfig, SplPoolAsset, VaultOpRecord,
};

/// Allocates value into a liquidity vault, or redeems shares back out.
#[derive(Accounts)]
#[instruction(vault_id: u8, root: [u8; 32], nullifiers: [[u8; 32]; 2])]
#[event_cpi]
pub struct ShieldedVaultOp<'info> {
    #[account(
        mut,
        address = federation_config.operator @ SolBridgeError::NotFederationRole,
    )]
    pub relayer: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[vault_id]],
        bump = liquidity_vault.bump,
        constraint = !liquidity_vault.sealed @ SolBridgeError::VaultWindowSealed,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    /// Read only: an allocation changes no balance and no limit.
    #[account(
        seeds = [SPL_POOL_ASSET_SEED, &[liquidity_vault.asset_id]],
        bump = spl_pool_asset.bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(
        mut,
        seeds = [SPL_POOL_ASSET_TREE_SEED, &[liquidity_vault.asset_id]],
        bump = pool_asset_tree.bump,
    )]
    pub pool_asset_tree: Box<Account<'info, PoolAssetTree>>,

    /// CHECK: checked against the nullifier in `spend_nullifiers`.
    #[account(mut)]
    pub nullifier_bucket_0: UncheckedAccount<'info>,

    /// CHECK: checked against the nullifier in `spend_nullifiers`.
    #[account(mut)]
    pub nullifier_bucket_1: UncheckedAccount<'info>,

    #[account(
        init,
        payer = relayer,
        space = VaultOpRecord::SPACE,
        seeds = [VAULT_OP_SEED, &nullifiers[0]],
        bump,
    )]
    pub vault_op_record: Box<Account<'info, VaultOpRecord>>,

    pub system_program: Program<'info, System>,
}

pub fn vault_op_ext_data_hash(
    vault_id: u8,
    relayer: &Pubkey,
    payload: &[u8; 32],
    notes: &[u8; 32],
) -> [u8; 32] {
    ext_data_hash(&[VAULT_OP_EXT_DOMAIN, &[vault_id], relayer.as_ref(), payload, notes])
}

#[allow(clippy::too_many_arguments)]
pub fn handler(
    ctx: Context<ShieldedVaultOp>,
    vault_id: u8,
    root: [u8; 32],
    nullifiers: Nullifiers,
    commitments: Commitments,
    notes: NoteCiphertexts,
    in_type: u8,
    out_type: u8,
    amount_digest: [u8; 32],
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
    ephemeral_pubkey: [u8; X25519_PUBKEY_LEN],
    iv: [u8; AEAD_IV_LEN],
    ciphertext: [u8; JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN],
    tag: [u8; AEAD_TAG_LEN],
) -> Result<()> {
    let vault = &ctx.accounts.liquidity_vault;
    require!(vault.vault_id == vault_id, SolBridgeError::InvalidVaultId);
    check_shape(&ctx.accounts.pool_asset_tree, &root, &commitments)?;

    let rate = vault.rate_for(in_type, out_type)?;

    let ext = vault_op_ext_data_hash(
        vault_id,
        &ctx.accounts.relayer.key(),
        &payload_hash(&ephemeral_pubkey, &iv, &ciphertext, &tag),
        &note_ciphertexts_hash(&notes),
    );
    verify_typed_join_split_proof(
        root,
        in_type,
        out_type,
        rate,
        [0u8; 32],
        ext,
        &nullifiers,
        &commitments,
        amount_digest,
        &proof_a,
        &proof_b,
        &proof_c,
    )?;

    spend_nullifiers(
        [
            &ctx.accounts.nullifier_bucket_0.to_account_info(),
            &ctx.accounts.nullifier_bucket_1.to_account_info(),
        ],
        &nullifiers,
        &ctx.accounts.relayer.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
    )?;
    let outputs = insert_outputs(
        &mut ctx.accounts.pool_asset_tree,
        &nullifiers,
        &commitments,
        &notes,
        ctx.accounts.liquidity_vault.asset_id,
    )?;
    emit_cpi!(outputs);

    let vault = &mut ctx.accounts.liquidity_vault;
    vault.pending_ops = vault
        .pending_ops
        .checked_add(1)
        .ok_or_else(|| error!(SolBridgeError::VaultNetOutOfRange))?;

    let record = &mut ctx.accounts.vault_op_record;
    record.nullifier_hash = nullifiers[0];
    record.payer = ctx.accounts.relayer.key();
    record.vault_id = vault_id;
    record.in_type = in_type;
    record.out_type = out_type;
    record.rate = rate;
    record.amount_digest = amount_digest;
    record.created_at = Clock::get()?.unix_timestamp;
    record.ephemeral_pubkey = ephemeral_pubkey;
    record.iv = iv;
    record.tag = tag;
    record.ciphertext = ciphertext.to_vec();
    record.bump = ctx.bumps.vault_op_record;
    Ok(())
}
