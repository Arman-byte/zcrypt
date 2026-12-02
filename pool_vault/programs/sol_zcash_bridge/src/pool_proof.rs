//! The external-data hash every proof binds (`extDataHash`).

use solana_sha256_hasher::hashv;

/// Hashes an instruction's external data (domain tag first) into the circuit's `extDataHash` input.
pub fn ext_data_hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut hash = hashv(parts).to_bytes();
    hash[0] = 0;
    hash
}
