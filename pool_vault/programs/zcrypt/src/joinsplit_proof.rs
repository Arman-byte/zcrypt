use anchor_lang::prelude::*;

use crate::constants::JOIN_SPLIT_EXT_DOMAIN;
use crate::pool_proof::ext_data_hash;

/// The BN254 scalar field modulus, big-endian — the same field circom works in.
pub const FIELD_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

pub fn public_amount_leaving(owed: u64) -> [u8; 32] {
    if owed == 0 {
        return [0u8; 32];
    }
    // p - owed, big-endian, by borrowing through the low 8 bytes.
    let mut result = FIELD_MODULUS;
    let low = u64::from_be_bytes(result[24..32].try_into().unwrap());
    let (difference, borrowed) = low.overflowing_sub(owed);
    result[24..32].copy_from_slice(&difference.to_be_bytes());
    if borrowed {
        for byte in result[0..24].iter_mut().rev() {
            let (next, wrapped) = byte.overflowing_sub(1);
            *byte = next;
            if !wrapped {
                break;
            }
        }
    }
    result
}

pub fn join_split_ext_data_hash(
    asset_id: u8,
    relayer: &Pubkey,
    fee: u64,
    payload_hash: &[u8; 32],
    notes_hash: &[u8; 32],
    payout_commitment: &[u8; 32],
) -> [u8; 32] {
    ext_data_hash(&[
        JOIN_SPLIT_EXT_DOMAIN,
        &[asset_id],
        relayer.as_ref(),
        &fee.to_le_bytes(),
        payload_hash,
        notes_hash,
        payout_commitment,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_leaving_is_the_field_modulus_minus_one() {
        let mut expected = FIELD_MODULUS;
        expected[31] -= 1;
        assert_eq!(public_amount_leaving(1), expected);
    }

    #[test]
    fn nothing_leaving_is_zero() {
        assert_eq!(public_amount_leaving(0), [0u8; 32]);
    }

    #[test]
    fn a_wrap_inside_the_low_limb_is_handled() {
        // p - 2 = 0x...43e1f593efffffff
        let encoded = public_amount_leaving(2);
        assert_eq!(&encoded[28..32], &[0xef, 0xff, 0xff, 0xff]);
        assert_eq!(encoded[0..28], FIELD_MODULUS[0..28]);
    }

    #[test]
    fn a_borrow_out_of_the_low_limb_is_handled() {
        let low = u64::from_be_bytes(FIELD_MODULUS[24..32].try_into().unwrap());
        let owed = low + 1;
        let encoded = public_amount_leaving(owed);
        // The byte above the limb came down by one...
        assert_eq!(encoded[23], FIELD_MODULUS[23] - 1);
        assert_eq!(encoded[0..23], FIELD_MODULUS[0..23]);
        // ...and the limb itself wrapped to the top of its range.
        assert_eq!(u64::from_be_bytes(encoded[24..32].try_into().unwrap()), u64::MAX);
    }

    #[test]
    fn the_largest_owed_still_encodes_below_the_modulus() {
        let encoded = public_amount_leaving(u64::MAX);
        assert!(encoded < FIELD_MODULUS);
        assert_ne!(encoded, [0u8; 32]);
    }
}
