//! Pyth push-feed prices, as a liquidity vault's mark checks against them.

use anchor_lang::prelude::*;

use crate::errors::SolBridgeError;
use crate::orca::U256;

pub const PYTH_RECEIVER_PROGRAM_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// sha256("account:PriceUpdateV2")[..8].
const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];

pub struct PythPrice {
    pub price: u64,
    pub exponent: i32,
}

pub fn read_price(
    info: &AccountInfo,
    feed_id: &[u8; 32],
    now: i64,
    max_age_secs: u32,
    max_confidence_bps: u16,
) -> Result<PythPrice> {
    require_keys_eq!(*info.owner, PYTH_RECEIVER_PROGRAM_ID, SolBridgeError::VaultOracleInvalid);
    let data = info.try_borrow_data()?;
    require!(data.len() >= 8 + 32 + 1, SolBridgeError::VaultOracleInvalid);
    require!(data[..8] == PRICE_UPDATE_V2_DISCRIMINATOR, SolBridgeError::VaultOracleInvalid);
    // VerificationLevel: tag 0 is Partial { num_signatures: u8 }, tag 1 Full.
    let tag = data[40];
    require!(tag == 1, SolBridgeError::VaultOracleInvalid);
    let at = 41;
    require!(data.len() >= at + 32 + 8 + 8 + 4 + 8, SolBridgeError::VaultOracleInvalid);
    require!(&data[at..at + 32] == feed_id, SolBridgeError::VaultOracleInvalid);
    let price = i64::from_le_bytes(data[at + 32..at + 40].try_into().unwrap());
    let confidence = u64::from_le_bytes(data[at + 40..at + 48].try_into().unwrap());
    let exponent = i32::from_le_bytes(data[at + 48..at + 52].try_into().unwrap());
    let publish_time = i64::from_le_bytes(data[at + 52..at + 60].try_into().unwrap());

    require!(price > 0, SolBridgeError::VaultOracleInvalid);
    require!(
        now.saturating_sub(publish_time) <= max_age_secs as i64,
        SolBridgeError::VaultOracleStale
    );
    require!(
        (confidence as u128) * 10_000 <= (price as u128) * max_confidence_bps as u128,
        SolBridgeError::VaultOracleInvalid
    );
    Ok(PythPrice { price: price as u64, exponent })
}

/// Whether the pool's price is within `max_deviation_bps` of the oracles'.
pub fn pool_matches_oracle(
    sqrt_price: u128,
    a: &PythPrice,
    b: &PythPrice,
    decimals_a: u8,
    decimals_b: u8,
    max_deviation_bps: u16,
) -> Result<bool> {
    let k = a.exponent - b.exponent + decimals_b as i32 - decimals_a as i32;
    require!(k.abs() <= 36, SolBridgeError::VaultOracleInvalid);
    let ten = |power: i32| U256::from(10u8).pow(U256::from(power as u32));
    let (num, den) = if k >= 0 {
        (U256::from(a.price) * ten(k), U256::from(b.price))
    } else {
        (U256::from(a.price), U256::from(b.price) * ten(-k))
    };
    let sqrt = U256::from(sqrt_price);
    let pool = (sqrt * sqrt)
        .checked_mul(den)
        .ok_or_else(|| error!(SolBridgeError::VaultOracleInvalid))?;
    let oracle = num
        .checked_mul(U256::from(1u8) << 128)
        .ok_or_else(|| error!(SolBridgeError::VaultOracleInvalid))?;
    let gap = if pool > oracle { pool - oracle } else { oracle - pool };
    let gap_scaled = gap
        .checked_mul(U256::from(10_000u32))
        .ok_or_else(|| error!(SolBridgeError::VaultOracleInvalid))?;
    let allowed = oracle
        .checked_mul(U256::from(max_deviation_bps))
        .ok_or_else(|| error!(SolBridgeError::VaultOracleInvalid))?;
    Ok(gap_scaled <= allowed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usd(price: u64, exponent: i32) -> PythPrice {
        PythPrice { price, exponent }
    }

    #[test]
    fn a_pool_at_the_oracle_price_matches() {
        let zec = usd(30_000_000_000, -8);
        let usdc = usd(100_000_000, -8);
        let sqrt3 = 31_950_697_969_885_030_203u128; // √3 · 2^64
        assert!(pool_matches_oracle(sqrt3, &zec, &usdc, 8, 6, 10).unwrap());
    }

    #[test]
    fn a_pool_two_percent_off_does_not() {
        let zec = usd(30_000_000_000, -8);
        let usdc = usd(100_000_000, -8);
        // √(3 · 1.02): the pool 2% above the oracles.
        let off = 32_268_623_193_096_908_115u128;
        assert!(!pool_matches_oracle(off, &zec, &usdc, 8, 6, 100).unwrap());
        assert!(pool_matches_oracle(off, &zec, &usdc, 8, 6, 250).unwrap());
    }

    #[test]
    fn exponents_and_decimals_cancel_either_way_round() {
        // The same prices with USDC as token A: the pool quotes ZEC base units per USDC base unit, 1/3.
        let zec = usd(30_000_000_000, -8);
        let usdc = usd(100_000_000, -8);
        let sqrt_third = 10_650_232_656_628_343_401u128; // √(1/3) · 2^64
        assert!(pool_matches_oracle(sqrt_third, &usdc, &zec, 6, 8, 10).unwrap());
    }
}
