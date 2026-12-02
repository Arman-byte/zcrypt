use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::constants::{
    AEAD_IV_LEN, AEAD_TAG_LEN, JOIN_SPLIT_INPUTS, JOIN_SPLIT_OUTPUTS, NOTE_CIPHERTEXT_LEN,
    X25519_PUBKEY_LEN,
};
use crate::errors::SolBridgeError;
use crate::pool_tree::{insert_leaf, is_known_root};
use crate::state::{JoinSplitOutputs, PoolAssetTree};

pub type Nullifiers = [[u8; 32]; JOIN_SPLIT_INPUTS];
pub type Commitments = [[u8; 32]; JOIN_SPLIT_OUTPUTS];
/// One encrypted note per output commitment — see `NOTE_CIPHERTEXT_LEN`.
pub type NoteCiphertexts = [[u8; NOTE_CIPHERTEXT_LEN]; JOIN_SPLIT_OUTPUTS];

/// Folds the encrypted notes into what the proof binds.
pub fn note_ciphertexts_hash(notes: &NoteCiphertexts) -> [u8; 32] {
    hashv(&[&notes[0], &notes[1]]).to_bytes()
}

pub fn payload_hash(
    ephemeral_pubkey: &[u8; X25519_PUBKEY_LEN],
    iv: &[u8; AEAD_IV_LEN],
    ciphertext: &[u8],
    tag: &[u8; AEAD_TAG_LEN],
) -> [u8; 32] {
    hashv(&[ephemeral_pubkey, iv, ciphertext, tag]).to_bytes()
}

/// The checks that do not depend on which way the value is going.
pub fn check_shape(tree: &PoolAssetTree, root: &[u8; 32], commitments: &Commitments) -> Result<()> {
    require!(is_known_root(tree, root), SolBridgeError::UnknownMerkleRoot);
    require!(
        commitments[0] != commitments[1],
        SolBridgeError::DuplicateOutputCommitment
    );
    Ok(())
}

pub fn insert_outputs(
    tree: &mut PoolAssetTree,
    nullifiers: &Nullifiers,
    commitments: &Commitments,
    notes: &NoteCiphertexts,
    asset_id: u8,
) -> Result<JoinSplitOutputs> {
    let first_leaf_index = insert_leaf(tree, commitments[0])?;
    insert_leaf(tree, commitments[1])?;
    Ok(JoinSplitOutputs {
        asset_id,
        first_leaf_index,
        nullifiers: *nullifiers,
        commitments: *commitments,
        note_ciphertexts: *notes,
    })
}
