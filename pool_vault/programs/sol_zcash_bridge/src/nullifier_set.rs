//! The set of spent join-split nullifiers, kept in sorted buckets.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{allocate, assign, create_account, transfer, Allocate, Assign, CreateAccount, Transfer};
use anchor_lang::Discriminator;

use crate::constants::{NULLIFIER_BUCKETS, NULLIFIER_BUCKET_SEED};
use crate::errors::SolBridgeError;
use crate::state::NullifierBucket;

const INDEX_OFFSET: usize = 8;
const BUMP_OFFSET: usize = INDEX_OFFSET + 2;
const COUNT_OFFSET: usize = BUMP_OFFSET + 1;
pub const NULLIFIER_BUCKET_HEADER_LEN: usize = COUNT_OFFSET + 4;
const ENTRY_LEN: usize = 32;

/// Which bucket a nullifier belongs in: its lowest bits.
pub fn nullifier_bucket_index(nullifier: &[u8; 32]) -> u16 {
    (u16::from_be_bytes([nullifier[30], nullifier[31]])) % NULLIFIER_BUCKETS
}

/// Marks both of an operation's input notes spent, refusing the operation if either already was.
pub fn spend_nullifiers<'info>(
    buckets: [&AccountInfo<'info>; 2],
    nullifiers: &[[u8; 32]; 2],
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
) -> Result<()> {
    for (bucket, nullifier) in buckets.into_iter().zip(nullifiers) {
        spend_nullifier(bucket, nullifier, payer, system_program)?;
    }
    Ok(())
}

fn spend_nullifier<'info>(
    bucket: &AccountInfo<'info>,
    nullifier: &[u8; 32],
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
) -> Result<()> {
    let index = nullifier_bucket_index(nullifier);
    if bucket.owner == &anchor_lang::system_program::ID {
        create_bucket(bucket, index, payer, system_program)?;
    } else {
        require_keys_eq!(*bucket.owner, crate::ID, SolBridgeError::InvalidNullifierBucket);
        let data = bucket.try_borrow_data()?;
        require!(
            data.len() >= NULLIFIER_BUCKET_HEADER_LEN
                && &data[..8] == NullifierBucket::DISCRIMINATOR
                && u16::from_le_bytes([data[INDEX_OFFSET], data[INDEX_OFFSET + 1]]) == index,
            SolBridgeError::InvalidNullifierBucket
        );
    }

    let (count, position) = {
        let data = bucket.try_borrow_data()?;
        let count = read_count(&data);
        let entries = &data[NULLIFIER_BUCKET_HEADER_LEN..NULLIFIER_BUCKET_HEADER_LEN + count * ENTRY_LEN];
        (count, search(entries, nullifier))
    };
    match position {
        // Found: the note was spent before, and the whole operation fails.
        Ok(_) => err!(SolBridgeError::NullifierAlreadySpent),
        Err(at) => insert_at(bucket, count, at, nullifier, payer, system_program),
    }
}

fn read_count(data: &[u8]) -> usize {
    u32::from_le_bytes(data[COUNT_OFFSET..COUNT_OFFSET + 4].try_into().unwrap()) as usize
}

/// Binary search over sorted 32-byte entries: `Ok(i)` if present, else where it would go.
fn search(entries: &[u8], nullifier: &[u8; 32]) -> std::result::Result<usize, usize> {
    let (mut low, mut high) = (0usize, entries.len() / ENTRY_LEN);
    while low < high {
        let mid = low + (high - low) / 2;
        match entries[mid * ENTRY_LEN..(mid + 1) * ENTRY_LEN].cmp(&nullifier[..]) {
            std::cmp::Ordering::Less => low = mid + 1,
            std::cmp::Ordering::Greater => high = mid,
            std::cmp::Ordering::Equal => return Ok(mid),
        }
    }
    Err(low)
}

fn insert_at<'info>(
    bucket: &AccountInfo<'info>,
    count: usize,
    at: usize,
    nullifier: &[u8; 32],
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
) -> Result<()> {
    let old_len = NULLIFIER_BUCKET_HEADER_LEN + count * ENTRY_LEN;
    let new_len = old_len + ENTRY_LEN;
    bucket.resize(new_len)?;
    top_up_rent(bucket, new_len, payer, system_program)?;

    let mut data = bucket.try_borrow_mut_data()?;
    let start = NULLIFIER_BUCKET_HEADER_LEN + at * ENTRY_LEN;
    data.copy_within(start..old_len, start + ENTRY_LEN);
    data[start..start + ENTRY_LEN].copy_from_slice(nullifier);
    let count = u32::try_from(count + 1).map_err(|_| error!(SolBridgeError::InvalidNullifierBucket))?;
    data[COUNT_OFFSET..COUNT_OFFSET + 4].copy_from_slice(&count.to_le_bytes());
    Ok(())
}

fn top_up_rent<'info>(
    bucket: &AccountInfo<'info>,
    len: usize,
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
) -> Result<()> {
    let needed = Rent::get()?.minimum_balance(len).saturating_sub(bucket.lamports());
    if needed > 0 {
        transfer(
            CpiContext::new(system_program.clone(), Transfer { from: payer.clone(), to: bucket.clone() }),
            needed,
        )?;
    }
    Ok(())
}

fn create_bucket<'info>(
    bucket: &AccountInfo<'info>,
    index: u16,
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
) -> Result<()> {
    let index_bytes = index.to_le_bytes();
    let (address, bump) = Pubkey::find_program_address(&[NULLIFIER_BUCKET_SEED, &index_bytes], &crate::ID);
    require_keys_eq!(bucket.key(), address, SolBridgeError::InvalidNullifierBucket);
    let signer: &[&[&[u8]]] = &[&[NULLIFIER_BUCKET_SEED, &index_bytes, &[bump]]];

    let len = NULLIFIER_BUCKET_HEADER_LEN;
    if bucket.lamports() == 0 {
        create_account(
            CpiContext::new_with_signer(
                system_program.clone(),
                CreateAccount { from: payer.clone(), to: bucket.clone() },
                signer,
            ),
            Rent::get()?.minimum_balance(len),
            len as u64,
            &crate::ID,
        )?;
    } else {
        top_up_rent(bucket, len, payer, system_program)?;
        allocate(
            CpiContext::new_with_signer(system_program.clone(), Allocate { account_to_allocate: bucket.clone() }, signer),
            len as u64,
        )?;
        assign(
            CpiContext::new_with_signer(system_program.clone(), Assign { account_to_assign: bucket.clone() }, signer),
            &crate::ID,
        )?;
    }

    let mut data = bucket.try_borrow_mut_data()?;
    data[..8].copy_from_slice(NullifierBucket::DISCRIMINATOR);
    data[INDEX_OFFSET..INDEX_OFFSET + 2].copy_from_slice(&index_bytes);
    data[BUMP_OFFSET] = bump;
    data[COUNT_OFFSET..COUNT_OFFSET + 4].copy_from_slice(&0u32.to_le_bytes());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries(values: &[u8]) -> Vec<u8> {
        values.iter().flat_map(|v| [*v; 32]).collect()
    }

    #[test]
    fn search_finds_present_and_insertion_points() {
        let sorted = entries(&[2, 5, 9]);
        assert_eq!(search(&sorted, &[5; 32]), Ok(1));
        assert_eq!(search(&sorted, &[1; 32]), Err(0));
        assert_eq!(search(&sorted, &[6; 32]), Err(2));
        assert_eq!(search(&sorted, &[10; 32]), Err(3));
        assert_eq!(search(&[], &[1; 32]), Err(0));
    }

    #[test]
    fn bucket_index_uses_low_bits() {
        let mut nullifier = [0x30u8; 32];
        nullifier[30] = 0xAB;
        nullifier[31] = 0xCD;
        assert_eq!(nullifier_bucket_index(&nullifier), 0xABCD % NULLIFIER_BUCKETS);
    }
}
