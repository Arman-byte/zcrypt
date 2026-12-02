use anchor_lang::prelude::*;
use groth16_solana::groth16::Groth16Verifier;

use crate::constants::{JOIN_SPLIT_INPUTS, JOIN_SPLIT_OUTPUTS};
use crate::errors::SolBridgeError;
use crate::joinsplit_typed_verifying_key::VERIFYINGKEY;

pub const TYPED_PUBLIC_INPUTS: usize = 6 + JOIN_SPLIT_INPUTS + JOIN_SPLIT_OUTPUTS + 1;

/// A small number as a field element, big-endian — how the circuit sees a type or a rate.
pub fn field(value: u64) -> [u8; 32] {
    let mut bytes = [0u8; 32];
    bytes[24..32].copy_from_slice(&value.to_be_bytes());
    bytes
}

/// A same-type operation: an ordinary deposit or spend, which is the typed circuit's degenerate case.
#[allow(clippy::too_many_arguments)]
pub fn verify_value_join_split_proof(
    root: [u8; 32],
    public_amount: [u8; 32],
    ext_data_hash: [u8; 32],
    nullifiers: &[[u8; 32]; JOIN_SPLIT_INPUTS],
    commitments: &[[u8; 32]; JOIN_SPLIT_OUTPUTS],
    proof_a: &[u8; 64],
    proof_b: &[u8; 128],
    proof_c: &[u8; 64],
) -> Result<()> {
    verify_typed_join_split_proof(
        root,
        crate::constants::NOTE_TYPE_VALUE,
        crate::constants::NOTE_TYPE_VALUE,
        crate::constants::VAULT_RATE_SCALE as u64,
        public_amount,
        ext_data_hash,
        nullifiers,
        commitments,
        [0u8; 32],
        proof_a,
        proof_b,
        proof_c,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn verify_typed_join_split_proof(
    root: [u8; 32],
    in_type: u8,
    out_type: u8,
    rate: u64,
    public_amount: [u8; 32],
    ext_data_hash: [u8; 32],
    nullifiers: &[[u8; 32]; JOIN_SPLIT_INPUTS],
    commitments: &[[u8; 32]; JOIN_SPLIT_OUTPUTS],
    amount_digest: [u8; 32],
    proof_a: &[u8; 64],
    proof_b: &[u8; 128],
    proof_c: &[u8; 64],
) -> Result<()> {
    let mut public_inputs = [[0u8; 32]; TYPED_PUBLIC_INPUTS];
    public_inputs[0] = root;
    public_inputs[1] = field(in_type as u64);
    public_inputs[2] = field(out_type as u64);
    public_inputs[3] = field(rate);
    public_inputs[4] = public_amount;
    public_inputs[5] = ext_data_hash;
    public_inputs[6..6 + JOIN_SPLIT_INPUTS].copy_from_slice(nullifiers);
    public_inputs[6 + JOIN_SPLIT_INPUTS..6 + JOIN_SPLIT_INPUTS + JOIN_SPLIT_OUTPUTS].copy_from_slice(commitments);
    public_inputs[TYPED_PUBLIC_INPUTS - 1] = amount_digest;

    let mut verifier = Groth16Verifier::new(proof_a, proof_b, proof_c, &public_inputs, &VERIFYINGKEY)
        .map_err(|_| SolBridgeError::InvalidJoinSplitProof)?;
    verifier
        .verify()
        .map_err(|_| SolBridgeError::InvalidJoinSplitProof)?;
    Ok(())
}
