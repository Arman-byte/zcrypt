use anchor_lang::prelude::*;

use crate::constants::{
    AEAD_IV_LEN, AEAD_TAG_LEN, FEDERATION_SEED, JOIN_SPLIT_OP_SEED,
    JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_TREE_SEED, X25519_PUBKEY_LEN,
};
use crate::errors::ZcryptError;
use crate::nullifier_set::spend_nullifiers;
use crate::join_split::{
    Commitments, NoteCiphertexts, Nullifiers, check_shape, note_ciphertexts_hash, payload_hash, insert_outputs,
};
use crate::joinsplit_proof::{join_split_ext_data_hash, public_amount_leaving};
use crate::joinsplit_typed_proof::verify_value_join_split_proof;
use crate::state::{
    JoinSplitOpRecord, PoolAssetTree, SolFederationConfig, SplPoolAsset,
};

#[derive(Accounts)]
#[instruction(asset_id: u8, root: [u8; 32], nullifiers: [[u8; 32]; 2])]
#[event_cpi]
pub struct ShieldedJoinSplit<'info> {
    #[account(mut)]
    pub relayer: Signer<'info>,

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
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(
        mut,
        seeds = [SPL_POOL_ASSET_TREE_SEED, &[asset_id]],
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
        space = JoinSplitOpRecord::SPACE,
        seeds = [JOIN_SPLIT_OP_SEED, &nullifiers[0]],
        bump,
    )]
    pub join_split_op_record: Box<Account<'info, JoinSplitOpRecord>>,

    pub system_program: Program<'info, System>,
}

#[allow(clippy::too_many_arguments)]
pub fn handler(
    ctx: Context<ShieldedJoinSplit>,
    asset_id: u8,
    root: [u8; 32],
    nullifiers: Nullifiers,
    commitments: Commitments,
    notes: NoteCiphertexts,
    owed: u64,
    fee: u64,
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
    ephemeral_pubkey: [u8; X25519_PUBKEY_LEN],
    iv: [u8; AEAD_IV_LEN],
    ciphertext: [u8; JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN],
    tag: [u8; AEAD_TAG_LEN],
    payout_commitment: [u8; 32],
) -> Result<()> {
    check_shape(&ctx.accounts.pool_asset_tree, &root, &commitments)?;
    require!(fee <= owed, ZcryptError::FeeExceedsOwed);

    let ext = join_split_ext_data_hash(
        asset_id,
        &ctx.accounts.relayer.key(),
        fee,
        &payload_hash(&ephemeral_pubkey, &iv, &ciphertext, &tag),
        &note_ciphertexts_hash(&notes),
        &payout_commitment,
    );
    verify_value_join_split_proof(
        root,
        public_amount_leaving(owed),
        ext,
        &nullifiers,
        &commitments,
        &proof_a,
        &proof_b,
        &proof_c,
    )?;

    // Bounds the damage a forged proof or a compromised key can do before someone pauses.
    let now = Clock::get()?.unix_timestamp;
    ctx.accounts
        .spl_pool_asset
        .limits
        .record_spend(owed, now)
        .map_err(|_| error!(ZcryptError::OwedExceedsLimit))?;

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
        asset_id,
    )?;
    emit_cpi!(outputs);

    let record = &mut ctx.accounts.join_split_op_record;
    record.nullifier_hash = nullifiers[0];
    // The relayer fronts this account's rent and gets it back at settlement.
    record.payer = ctx.accounts.relayer.key();
    record.asset_id = asset_id;
    record.owed = owed;
    record.fee = fee;
    record.created_at = now;
    record.ephemeral_pubkey = ephemeral_pubkey;
    record.iv = iv;
    record.tag = tag;
    record.ciphertext = ciphertext.to_vec();
    record.bump = ctx.bumps.join_split_op_record;
    record.payout_commitment = payout_commitment;
    Ok(())
}
