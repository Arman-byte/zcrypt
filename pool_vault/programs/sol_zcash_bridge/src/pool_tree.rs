//! On-chain incremental Poseidon Merkle tree for each pool asset.

use anchor_lang::prelude::*;
use light_hasher::{Hasher, Poseidon};

use crate::constants::{POOL_ROOT_HISTORY_SIZE, POOL_TREE_LEVELS};
use crate::errors::SolBridgeError;
use crate::pool_zero_hashes::ZERO_HASHES;
use crate::state::PoolAssetTree;

fn hash_left_right(left: &[u8; 32], right: &[u8; 32]) -> Result<[u8; 32]> {
    Poseidon::hashv(&[left, right]).map_err(|_| SolBridgeError::PoolTreeHashFailed.into())
}

/// The tree's moving parts.
pub trait IncrementalTree {
    fn next_index(&self) -> u32;
    fn set_next_index(&mut self, value: u32);
    fn current_root_index(&self) -> u8;
    fn set_current_root_index(&mut self, value: u8);
    fn roots(&self) -> &[[u8; 32]; POOL_ROOT_HISTORY_SIZE];
    fn roots_mut(&mut self) -> &mut [[u8; 32]; POOL_ROOT_HISTORY_SIZE];
    fn filled_subtrees_mut(&mut self) -> &mut Vec<[u8; 32]>;
    fn filled_subtree(&self, level: usize) -> [u8; 32];
}

macro_rules! impl_incremental_tree {
    ($ty:ty) => {
        impl IncrementalTree for $ty {
            fn next_index(&self) -> u32 {
                self.next_index
            }
            fn set_next_index(&mut self, value: u32) {
                self.next_index = value;
            }
            fn current_root_index(&self) -> u8 {
                self.current_root_index
            }
            fn set_current_root_index(&mut self, value: u8) {
                self.current_root_index = value;
            }
            fn roots(&self) -> &[[u8; 32]; POOL_ROOT_HISTORY_SIZE] {
                &self.roots
            }
            fn roots_mut(&mut self) -> &mut [[u8; 32]; POOL_ROOT_HISTORY_SIZE] {
                &mut self.roots
            }
            fn filled_subtrees_mut(&mut self) -> &mut Vec<[u8; 32]> {
                &mut self.filled_subtrees
            }
            fn filled_subtree(&self, level: usize) -> [u8; 32] {
                self.filled_subtrees[level]
            }
        }
    };
}

impl_incremental_tree!(PoolAssetTree);

/// Resets any tree's moving parts to the canonical empty tree.
fn reset_empty<T: IncrementalTree>(tree: &mut T) {
    tree.set_next_index(0);
    tree.set_current_root_index(0);
    for root in tree.roots_mut().iter_mut() {
        *root = [0u8; 32];
    }
    tree.roots_mut()[0] = ZERO_HASHES[POOL_TREE_LEVELS];
    *tree.filled_subtrees_mut() = ZERO_HASHES[..POOL_TREE_LEVELS].to_vec();
}

pub fn init_empty_asset(tree: &mut PoolAssetTree, asset_id: u8, bump: u8) {
    tree.asset_id = asset_id;
    reset_empty(tree);
    tree.bump = bump;
}

pub fn insert_leaf<T: IncrementalTree>(tree: &mut T, leaf: [u8; 32]) -> Result<u32> {
    require!(
        (tree.next_index() as u64) < (1u64 << POOL_TREE_LEVELS),
        SolBridgeError::PoolTreeFull
    );

    let leaf_index = tree.next_index();
    let next_index = leaf_index.checked_add(1).ok_or(SolBridgeError::PoolTreeFull)?;
    let mut current_index = leaf_index as usize;
    let mut current_hash = leaf;

    for i in 0..POOL_TREE_LEVELS {
        let (left, right) = if current_index % 2 == 0 {
            tree.filled_subtrees_mut()[i] = current_hash;
            (current_hash, ZERO_HASHES[i])
        } else {
            (tree.filled_subtree(i), current_hash)
        };

        current_hash = hash_left_right(&left, &right)?;
        current_index /= 2;
    }

    tree.set_next_index(next_index);
    let next_root = ((tree.current_root_index() as usize + 1) % POOL_ROOT_HISTORY_SIZE) as u8;
    tree.set_current_root_index(next_root);
    tree.roots_mut()[next_root as usize] = current_hash;

    Ok(leaf_index)
}

pub fn is_known_root<T: IncrementalTree>(tree: &T, root: &[u8; 32]) -> bool {
    *root != [0u8; 32] && tree.roots().iter().any(|r| r == root)
}
