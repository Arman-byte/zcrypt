use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};

use crate::errors::SolBridgeError;

mod wide {
    uint::construct_uint! {
        pub struct U256(4);
    }
}
pub use wide::U256;

pub const WHIRLPOOL_PROGRAM_ID: Pubkey = pubkey!("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");

/// Orca's tick bounds; a sqrt price outside them is not one a pool can have.
pub const MIN_TICK_INDEX: i32 = -443_636;
pub const MAX_TICK_INDEX: i32 = 443_636;

const POSITIVE: [u128; 18] = [
    79236085330515764027303304731,
    79244008939048815603706035061,
    79259858533276714757314932305,
    79291567232598584799939703904,
    79355022692464371645785046466,
    79482085999252804386437311141,
    79736823300114093921829183326,
    80248749790819932309965073892,
    81282483887344747381513967011,
    83390072131320151908154831281,
    87770609709833776024991924138,
    97234110755111693312479820773,
    119332217159966728226237229890,
    179736315981702064433883588727,
    407748233172238350107850275304,
    2098478828474011932436660412517,
    55581415166113811149459800483533,
    38992368544603139932233054999993551,
];

const NEGATIVE: [u128; 18] = [
    18444899583751176498,
    18443055278223354162,
    18439367220385604838,
    18431993317065449817,
    18417254355718160513,
    18387811781193591352,
    18329067761203520168,
    18212142134806087854,
    17980523815641551639,
    17526086738831147013,
    16651378430235024244,
    15030750278693429944,
    12247334978882834399,
    8131365268884726200,
    3584323654723342297,
    696457651847595233,
    26294789957452057,
    37481735321082,
];

/// The Q64.64 square root of `1.0001^tick` — exactly what Orca stores.
pub fn sqrt_price_from_tick(tick: i32) -> Result<u128> {
    require!(
        (MIN_TICK_INDEX..=MAX_TICK_INDEX).contains(&tick),
        SolBridgeError::VaultPositionMismatch
    );
    let magnitude = tick.unsigned_abs();
    let value = if tick >= 0 {
        // Q96 arithmetic, shifted down to Q64 at the end.
        let mut ratio = U256::from(if magnitude & 1 != 0 {
            79232123823359799118286999567u128
        } else {
            79228162514264337593543950336u128
        });
        for (bit, factor) in POSITIVE.iter().enumerate() {
            if magnitude & (2 << bit) != 0 {
                ratio = (ratio * U256::from(*factor)) >> 96;
            }
        }
        ratio >> 32
    } else {
        let mut ratio = U256::from(if magnitude & 1 != 0 {
            18445821805675392311u128
        } else {
            18446744073709551616u128
        });
        for (bit, factor) in NEGATIVE.iter().enumerate() {
            if magnitude & (2 << bit) != 0 {
                ratio = (ratio * U256::from(*factor)) >> 64;
            }
        }
        ratio
    };
    Ok(value.as_u128())
}

fn amount_a(liquidity: u128, sqrt_lower: u128, sqrt_upper: u128) -> u128 {
    if sqrt_upper <= sqrt_lower || sqrt_lower == 0 {
        return 0;
    }
    let spread = U256::from(liquidity) * U256::from(sqrt_upper - sqrt_lower);
    let once = spread / U256::from(sqrt_upper);
    let value = (once << 64) / U256::from(sqrt_lower);
    saturate(value)
}

/// Token B between two sqrt prices: `L · (√b − √a) / 2^64`, floored.
fn amount_b(liquidity: u128, sqrt_lower: u128, sqrt_upper: u128) -> u128 {
    if sqrt_upper <= sqrt_lower {
        return 0;
    }
    saturate((U256::from(liquidity) * U256::from(sqrt_upper - sqrt_lower)) >> 64)
}

fn saturate(value: U256) -> u128 {
    if value > U256::from(u128::MAX) {
        u128::MAX
    } else {
        value.as_u128()
    }
}

pub fn position_amounts(liquidity: u128, sqrt_price: u128, sqrt_lower: u128, sqrt_upper: u128) -> (u128, u128) {
    if sqrt_price <= sqrt_lower {
        (amount_a(liquidity, sqrt_lower, sqrt_upper), 0)
    } else if sqrt_price >= sqrt_upper {
        (0, amount_b(liquidity, sqrt_lower, sqrt_upper))
    } else {
        (amount_a(liquidity, sqrt_price, sqrt_upper), amount_b(liquidity, sqrt_lower, sqrt_price))
    }
}

pub fn value_in_asset(a: u128, b: u128, sqrt_price: u128, asset_is_a: bool) -> Result<u64> {
    require!(sqrt_price > 0, SolBridgeError::VaultPositionMismatch);
    let price = U256::from(sqrt_price);
    let total = if asset_is_a {
        let b_in_a = ((U256::from(b) << 128) / price) / price;
        U256::from(a) + b_in_a
    } else {
        let a_in_b = ((U256::from(a) * price) >> 64) * price >> 64;
        U256::from(b) + a_in_b
    };
    require!(total <= U256::from(u64::MAX), SolBridgeError::VaultNetOutOfRange);
    Ok(total.as_u64())
}

const WHIRLPOOL_DISCRIMINATOR: [u8; 8] = [63, 149, 209, 12, 225, 128, 99, 9];
const POSITION_DISCRIMINATOR: [u8; 8] = [170, 188, 143, 228, 122, 64, 247, 208];

/// The fields of a Whirlpool the vault reads.
pub struct WhirlpoolView {
    pub sqrt_price: u128,
    pub tick_current_index: i32,
    pub token_mint_a: Pubkey,
    pub token_vault_a: Pubkey,
    pub token_mint_b: Pubkey,
    pub token_vault_b: Pubkey,
    pub tick_spacing: u16,
}

fn read<const N: usize>(data: &[u8], at: usize) -> Result<[u8; N]> {
    data.get(at..at + N)
        .and_then(|slice| slice.try_into().ok())
        .ok_or_else(|| error!(SolBridgeError::VaultPositionMismatch))
}

/// Reads a Whirlpool, refusing anything Orca doesn't own or that isn't one.
pub fn read_whirlpool(info: &AccountInfo) -> Result<WhirlpoolView> {
    require_keys_eq!(*info.owner, WHIRLPOOL_PROGRAM_ID, SolBridgeError::VaultPositionMismatch);
    let data = info.try_borrow_data()?;
    require!(read::<8>(&data, 0)? == WHIRLPOOL_DISCRIMINATOR, SolBridgeError::VaultPositionMismatch);
    Ok(WhirlpoolView {
        tick_spacing: u16::from_le_bytes(read(&data, 41)?),
        sqrt_price: u128::from_le_bytes(read(&data, 65)?),
        tick_current_index: i32::from_le_bytes(read(&data, 81)?),
        token_mint_a: Pubkey::new_from_array(read(&data, 101)?),
        token_vault_a: Pubkey::new_from_array(read(&data, 133)?),
        token_mint_b: Pubkey::new_from_array(read(&data, 181)?),
        token_vault_b: Pubkey::new_from_array(read(&data, 213)?),
    })
}

pub struct PositionView {
    pub whirlpool: Pubkey,
    pub position_mint: Pubkey,
    pub liquidity: u128,
    pub tick_lower_index: i32,
    pub tick_upper_index: i32,
    pub fee_owed_a: u64,
    pub fee_owed_b: u64,
}

pub fn read_position(info: &AccountInfo) -> Result<PositionView> {
    require_keys_eq!(*info.owner, WHIRLPOOL_PROGRAM_ID, SolBridgeError::VaultPositionMismatch);
    let data = info.try_borrow_data()?;
    require!(read::<8>(&data, 0)? == POSITION_DISCRIMINATOR, SolBridgeError::VaultPositionMismatch);
    Ok(PositionView {
        whirlpool: Pubkey::new_from_array(read(&data, 8)?),
        position_mint: Pubkey::new_from_array(read(&data, 40)?),
        liquidity: u128::from_le_bytes(read(&data, 72)?),
        tick_lower_index: i32::from_le_bytes(read(&data, 88)?),
        tick_upper_index: i32::from_le_bytes(read(&data, 92)?),
        fee_owed_a: u64::from_le_bytes(read(&data, 112)?),
        fee_owed_b: u64::from_le_bytes(read(&data, 136)?),
    })
}

/// The Position PDA for a position mint.
pub fn position_address(position_mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"position", position_mint.as_ref()], &WHIRLPOOL_PROGRAM_ID)
}

fn instruction(discriminator: [u8; 8], args: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = discriminator.to_vec();
    data.extend(args);
    Instruction { program_id: WHIRLPOOL_PROGRAM_ID, accounts, data }
}

pub fn open_position_ix(
    funder: Pubkey,
    owner: Pubkey,
    position: Pubkey,
    position_bump: u8,
    position_mint: Pubkey,
    position_token_account: Pubkey,
    whirlpool: Pubkey,
    tick_lower: i32,
    tick_upper: i32,
) -> Instruction {
    let mut args = vec![position_bump];
    args.extend(tick_lower.to_le_bytes());
    args.extend(tick_upper.to_le_bytes());
    instruction(
        [135, 128, 47, 77, 15, 152, 240, 49],
        args,
        vec![
            AccountMeta::new(funder, true),
            AccountMeta::new_readonly(owner, false),
            AccountMeta::new(position, false),
            AccountMeta::new(position_mint, true),
            AccountMeta::new(position_token_account, false),
            AccountMeta::new_readonly(whirlpool, false),
            AccountMeta::new_readonly(anchor_spl::token::ID, false),
            AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
            AccountMeta::new_readonly(anchor_lang::solana_program::sysvar::rent::ID, false),
            AccountMeta::new_readonly(anchor_spl::associated_token::ID, false),
        ],
    )
}

/// The accounts `increase_liquidity` and `decrease_liquidity` share, in the IDL's order.
pub struct LiquidityAccounts {
    pub whirlpool: Pubkey,
    pub position_authority: Pubkey,
    pub position: Pubkey,
    pub position_token_account: Pubkey,
    pub token_owner_account_a: Pubkey,
    pub token_owner_account_b: Pubkey,
    pub token_vault_a: Pubkey,
    pub token_vault_b: Pubkey,
    pub tick_array_lower: Pubkey,
    pub tick_array_upper: Pubkey,
}

impl LiquidityAccounts {
    fn metas(&self) -> Vec<AccountMeta> {
        vec![
            AccountMeta::new(self.whirlpool, false),
            AccountMeta::new_readonly(anchor_spl::token::ID, false),
            AccountMeta::new_readonly(self.position_authority, true),
            AccountMeta::new(self.position, false),
            AccountMeta::new_readonly(self.position_token_account, false),
            AccountMeta::new(self.token_owner_account_a, false),
            AccountMeta::new(self.token_owner_account_b, false),
            AccountMeta::new(self.token_vault_a, false),
            AccountMeta::new(self.token_vault_b, false),
            AccountMeta::new(self.tick_array_lower, false),
            AccountMeta::new(self.tick_array_upper, false),
        ]
    }
}

pub fn increase_liquidity_ix(accounts: &LiquidityAccounts, liquidity: u128, max_a: u64, max_b: u64) -> Instruction {
    let mut args = liquidity.to_le_bytes().to_vec();
    args.extend(max_a.to_le_bytes());
    args.extend(max_b.to_le_bytes());
    instruction([46, 156, 243, 118, 13, 205, 251, 178], args, accounts.metas())
}

pub fn decrease_liquidity_ix(accounts: &LiquidityAccounts, liquidity: u128, min_a: u64, min_b: u64) -> Instruction {
    let mut args = liquidity.to_le_bytes().to_vec();
    args.extend(min_a.to_le_bytes());
    args.extend(min_b.to_le_bytes());
    instruction([160, 38, 208, 111, 104, 91, 44, 1], args, accounts.metas())
}

pub fn collect_fees_ix(accounts: &LiquidityAccounts) -> Instruction {
    instruction(
        [164, 152, 207, 99, 30, 186, 19, 182],
        vec![],
        vec![
            AccountMeta::new_readonly(accounts.whirlpool, false),
            AccountMeta::new_readonly(accounts.position_authority, true),
            AccountMeta::new(accounts.position, false),
            AccountMeta::new_readonly(accounts.position_token_account, false),
            AccountMeta::new(accounts.token_owner_account_a, false),
            AccountMeta::new(accounts.token_vault_a, false),
            AccountMeta::new(accounts.token_owner_account_b, false),
            AccountMeta::new(accounts.token_vault_b, false),
            AccountMeta::new_readonly(anchor_spl::token::ID, false),
        ],
    )
}

pub fn update_fees_and_rewards_ix(
    whirlpool: Pubkey,
    position: Pubkey,
    tick_array_lower: Pubkey,
    tick_array_upper: Pubkey,
) -> Instruction {
    instruction(
        [154, 230, 250, 13, 236, 209, 75, 223],
        vec![],
        vec![
            AccountMeta::new(whirlpool, false),
            AccountMeta::new(position, false),
            AccountMeta::new_readonly(tick_array_lower, false),
            AccountMeta::new_readonly(tick_array_upper, false),
        ],
    )
}

pub struct SwapAccounts {
    pub token_authority: Pubkey,
    pub whirlpool: Pubkey,
    pub token_owner_account_a: Pubkey,
    pub token_vault_a: Pubkey,
    pub token_owner_account_b: Pubkey,
    pub token_vault_b: Pubkey,
    pub tick_arrays: [Pubkey; 3],
    pub oracle: Pubkey,
}

pub fn swap_ix(
    accounts: &SwapAccounts,
    amount: u64,
    other_amount_threshold: u64,
    sqrt_price_limit: u128,
    a_to_b: bool,
) -> Instruction {
    let mut args = amount.to_le_bytes().to_vec();
    args.extend(other_amount_threshold.to_le_bytes());
    args.extend(sqrt_price_limit.to_le_bytes());
    args.push(1); // amount_specified_is_input: the vault always spends an exact amount
    args.push(a_to_b as u8);
    instruction(
        [248, 198, 158, 145, 225, 117, 135, 200],
        args,
        vec![
            AccountMeta::new_readonly(anchor_spl::token::ID, false),
            AccountMeta::new_readonly(accounts.token_authority, true),
            AccountMeta::new(accounts.whirlpool, false),
            AccountMeta::new(accounts.token_owner_account_a, false),
            AccountMeta::new(accounts.token_vault_a, false),
            AccountMeta::new(accounts.token_owner_account_b, false),
            AccountMeta::new(accounts.token_vault_b, false),
            AccountMeta::new(accounts.tick_arrays[0], false),
            AccountMeta::new(accounts.tick_arrays[1], false),
            AccountMeta::new(accounts.tick_arrays[2], false),
            AccountMeta::new(accounts.oracle, false),
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SDK_VECTORS: &[(i32, u128)] = &include!("orca_sdk_vectors.in");

    #[test]
    fn tick_math_matches_the_sdk_exactly() {
        for (tick, expected) in SDK_VECTORS {
            assert_eq!(sqrt_price_from_tick(*tick).unwrap(), *expected, "tick {tick}");
        }
    }

    #[test]
    fn tick_zero_is_one() {
        assert_eq!(sqrt_price_from_tick(0).unwrap(), 1u128 << 64);
    }

    #[test]
    fn a_position_is_all_a_below_its_range_and_all_b_above() {
        let (lower, upper) = (sqrt_price_from_tick(-100).unwrap(), sqrt_price_from_tick(100).unwrap());
        let below = position_amounts(1_000_000_000, sqrt_price_from_tick(-200).unwrap(), lower, upper);
        assert!(below.0 > 0 && below.1 == 0);
        let above = position_amounts(1_000_000_000, sqrt_price_from_tick(200).unwrap(), lower, upper);
        assert!(above.0 == 0 && above.1 > 0);
        let inside = position_amounts(1_000_000_000, 1u128 << 64, lower, upper);
        assert!(inside.0 > 0 && inside.1 > 0);
        // Symmetric range around price 1: the two sides are (almost) equal.
        assert!(inside.0.abs_diff(inside.1) <= 1);
    }

    #[test]
    fn valuation_at_price_one_just_adds() {
        let one = 1u128 << 64;
        assert_eq!(value_in_asset(300, 700, one, true).unwrap(), 1_000);
        assert_eq!(value_in_asset(300, 700, one, false).unwrap(), 1_000);
    }

    #[test]
    fn valuation_at_price_four() {
        // √p = 2 → 4 B per A. 1 A + 8 B is 3 A, or 12 B.
        let two = 2u128 << 64;
        assert_eq!(value_in_asset(1, 8, two, true).unwrap(), 3);
        assert_eq!(value_in_asset(1, 8, two, false).unwrap(), 12);
    }

    #[test]
    fn valuation_rounds_down() {
        // √p = 2: 3 B is 0.75 A, which counts as nothing.
        assert_eq!(value_in_asset(0, 3, 2u128 << 64, true).unwrap(), 0);
    }
}
