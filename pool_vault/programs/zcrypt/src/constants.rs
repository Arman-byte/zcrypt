/// PDA seed prefixes.
pub const FEDERATION_SEED: &[u8] = b"sol_federation";

pub const POOL_TREE_LEVELS: usize = 32;
pub const POOL_ROOT_HISTORY_SIZE: usize = 32;

pub const X25519_PUBKEY_LEN: usize = 32;
/// ChaCha20-Poly1305 nonce/IV length.
pub const AEAD_IV_LEN: usize = 12;
/// ChaCha20-Poly1305 authentication tag length.
pub const AEAD_TAG_LEN: usize = 16;


pub const SPL_POOL_ASSET_SEED: &[u8] = b"spl_pool_asset";
pub const SPL_POOL_ASSET_TREE_SEED: &[u8] = b"spl_pool_asset_tree";
pub const SPL_POOL_ASSET_VAULT_SEED: &[u8] = b"spl_pool_asset_vault";
pub const JOIN_SPLIT_OP_SEED: &[u8] = b"join_split_op";
pub const NULLIFIER_BUCKET_SEED: &[u8] = b"nullifier_bucket";
pub const NULLIFIER_BUCKETS: u16 = 4096;

/// Binds a join-split proof to the operation that carries it.
pub const JOIN_SPLIT_EXT_DOMAIN: &[u8] = b"join_split_v3";

/// 208, not the 240 it was: the payout commitment took the other 32 bytes of the transaction.
pub const JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN: usize = 208;

pub const JOIN_SPLIT_INPUTS: usize = 2;
pub const JOIN_SPLIT_OUTPUTS: usize = 2;

pub const NOTE_EPHEMERAL_LEN: usize = 32;
pub const NOTE_AMOUNT_CIPHERTEXT_LEN: usize = 8;
pub const NOTE_TAG_LEN: usize = 16;
pub const NOTE_CIPHERTEXT_LEN: usize = NOTE_EPHEMERAL_LEN + NOTE_AMOUNT_CIPHERTEXT_LEN + NOTE_TAG_LEN;

pub const LIQUIDITY_VAULT_SEED: &[u8] = b"liquidity_vault";

pub const VAULT_RATE_SCALE: u128 = 1_000_000_000_000;

/// A note's type, which is the fourth field of its commitment.
pub const NOTE_TYPE_VALUE: u8 = 0;

pub const VAULT_OP_SEED: &[u8] = b"vault_op";

/// Binds a vault operation's proof to the operation carrying it.
pub const VAULT_OP_EXT_DOMAIN: &[u8] = b"vault_op_v1";

/// Domain of a join-split's payout commitment: who settlement must pay, and how much.
pub const PAYOUT_COMMITMENT_DOMAIN: &[u8] = b"zcrypt_payout_v1";
pub const PAYOUT_SALT_LEN: usize = 16;
/// How long the operator has to settle an operation before its owner may settle it.
#[cfg(not(feature = "short-self-settle"))]
pub const SELF_SETTLE_DELAY_SECS: i64 = 86_400;
#[cfg(feature = "short-self-settle")]
pub const SELF_SETTLE_DELAY_SECS: i64 = 10;
/// After a withdrawal-fee change, operations created within this long pay the lower of the two rates.
pub const POOL_FEE_GRACE_SECS: i64 = 3_600;
