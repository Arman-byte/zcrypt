use anchor_lang::prelude::*;

use crate::constants::{
    AEAD_IV_LEN, AEAD_TAG_LEN, JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN, NOTE_CIPHERTEXT_LEN,
    POOL_FEE_GRACE_SECS, POOL_ROOT_HISTORY_SIZE, POOL_TREE_LEVELS, VAULT_RATE_SCALE, X25519_PUBKEY_LEN,
};
use crate::tier_limits::TierLimits;

/// Singleton config for this program's own federation.
#[account]
pub struct SolFederationConfig {
    pub authority: Pubkey,
    pub operator: Pubkey,
    pub pending_authority: Pubkey,
    /// Circuit breaker: halts deposits, spends, vault operations and settlements.
    pub paused: bool,
    /// The federation's X25519 public key.
    pub compliance_viewing_pubkey: [u8; 32],
    pub bump: u8,
}

impl SolFederationConfig {
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 1 + 32 + 1;

    pub fn require_distinct_roles(authority: &Pubkey, operator: &Pubkey) -> Result<()> {
        require!(
            authority != operator && *authority != Pubkey::default() && *operator != Pubkey::default(),
            crate::errors::ZcryptError::InvalidRoleKeys
        );
        Ok(())
    }
}

#[account]
pub struct PoolAssetTree {
    pub asset_id: u8,
    pub next_index: u32,
    pub current_root_index: u8,
    pub roots: [[u8; 32]; POOL_ROOT_HISTORY_SIZE],
    /// Always `POOL_TREE_LEVELS` long.
    pub filled_subtrees: Vec<[u8; 32]>,
    pub bump: u8,
}

impl PoolAssetTree {
    pub const SPACE: usize = 8 + 1 + 4 + 1 + 32 * POOL_ROOT_HISTORY_SIZE + (4 + 32 * POOL_TREE_LEVELS) + 1;
}

#[account]
pub struct SplPoolAsset {
    pub asset_id: u8,
    pub mint: Pubkey,
    pub limits: TierLimits,
    pub bump: u8,
    pub deposit_fee_bps: u16,
    pub withdraw_fee_bps: u16,
    /// The withdrawal fee before the last change, and when it changed.
    pub prev_withdraw_fee_bps: u16,
    pub withdraw_fee_changed_at: i64,
    /// The token account deposit fees are paid to.
    pub fee_treasury: Pubkey,
}

impl SplPoolAsset {
    pub const SPACE: usize = 8 + 1 + 32 + TierLimits::SPACE + 1 + 2 + 2 + 2 + 8 + 32;

    /// What a deposit of `amount` from `depositor` must pay.
    pub fn deposit_fee(&self, amount: u64, depositor: &Pubkey, operator: &Pubkey) -> u64 {
        if depositor == operator {
            return 0;
        }
        let bps = self.deposit_fee_bps.min(MAX_POOL_FEE_BPS) as u128;
        // At most 1% of a u64, so it fits back.
        (amount as u128 * bps / 10_000) as u64
    }

    /// The withdrawal fee rate for an operation created at `created_at`: the lower of the old and new
    /// rate for `POOL_FEE_GRACE_SECS` after a change (`scripts/pool_fees.ts` `withdrawFeeBpsAt`).
    pub fn withdraw_fee_bps_at(&self, created_at: i64) -> u16 {
        let bps = if created_at < self.withdraw_fee_changed_at.saturating_add(POOL_FEE_GRACE_SECS) {
            self.withdraw_fee_bps.min(self.prev_withdraw_fee_bps)
        } else {
            self.withdraw_fee_bps
        };
        bps.min(MAX_POOL_FEE_BPS)
    }
}

pub const MAX_POOL_FEE_BPS: u16 = 100;

/// One join-split operation, awaiting settlement.
#[account]
pub struct JoinSplitOpRecord {
    /// This operation's first input nullifier — also the account's seed.
    pub nullifier_hash: [u8; 32],
    pub payer: Pubkey,
    pub asset_id: u8,
    /// What the vault owes for this operation, in token base units: the recipient's payment plus `fee`.
    pub owed: u64,
    /// The relayer's share of `owed`, bound into the proof.
    pub fee: u64,
    pub created_at: i64,
    /// Encrypted to the federation's `compliance_viewing_pubkey`: the action and the recipient.
    pub ephemeral_pubkey: [u8; X25519_PUBKEY_LEN],
    pub iv: [u8; AEAD_IV_LEN],
    pub tag: [u8; AEAD_TAG_LEN],
    pub ciphertext: Vec<u8>,
    pub bump: u8,
    /// Bound into the proof: `payout::commitment` of the wallet settlement must pay and how much.
    /// Every operation has one, so a withdrawal looks like any other until it is settled.
    pub payout_commitment: [u8; 32],
}

impl JoinSplitOpRecord {
    pub const SPACE: usize = 8
        + 32
        + 32
        + 1
        + 8
        + 8
        + 8
        + X25519_PUBKEY_LEN
        + AEAD_IV_LEN
        + AEAD_TAG_LEN
        + (4 + JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN)
        + 1
        + 32;
}

/// The header of one bucket of the spent-nullifier set.
#[account]
pub struct NullifierBucket {
    pub index: u16,
    pub bump: u8,
    pub count: u32,
}

const _: () = assert!(NOTE_CIPHERTEXT_LEN == 56);

#[event]
pub struct JoinSplitOutputs {
    pub asset_id: u8,
    pub first_leaf_index: u32,
    pub nullifiers: [[u8; 32]; 2],
    pub commitments: [[u8; 32]; 2],
    pub note_ciphertexts: [[u8; 56]; 2],
}

/// One liquidity vault: a market, a range, and the shares that claim it.
#[account]
pub struct LiquidityVault {
    /// Also the **note type** of this vault's shares.
    pub vault_id: u8,
    /// The pool asset this vault draws on.
    pub asset_id: u8,
    pub venue: u8,
    /// The whirlpool or lb_pair this vault provides to.
    pub market: Pubkey,
    /// The range, in the venue's own units. Immutable, like the market.
    pub tick_lower: i32,
    pub tick_upper: i32,
    /// Shares outstanding, and what backs them in the asset's base units.
    pub total_shares: u64,
    pub deployed: u64,
    /// When `deployed` was last marked.
    pub valued_at: i64,
    /// Operations proved against the current rate and not yet netted.
    pub pending_ops: u32,
    /// Set while a window is being netted.
    pub sealed: bool,
    /// Windows netted so far. Public, like the net of each one.
    pub window: u32,
    pub bump: u8,

    /// The Orca Position this vault owns, or the default key before `open_vault_position`.
    pub position: Pubkey,
    pub position_mint: Pubkey,
    pub undeployed: u64,
    pub owed_to_pool: u64,
    /// The pool's sqrt price when the vault was last marked.
    pub marked_sqrt_price: u128,
    /// Whether the vault's asset is the pool's token A (otherwise B).
    pub asset_is_a: bool,

    /// Pyth feed ids for the pool's token A and token B, set by the authority.
    pub oracle_feed_a: [u8; 32],
    pub oracle_feed_b: [u8; 32],
    pub oracle_max_age_secs: u32,
    pub oracle_max_deviation_bps: u16,
    pub oracle_max_confidence_bps: u16,
    pub decimals_a: u8,
    pub decimals_b: u8,
    /// The sealed window's net has been applied, and the vault waits only for its mark.
    pub netted: bool,

    /// Kept back from every redemption, in bps of what the shares are worth.
    pub withdraw_fee_bps: u16,
    pub performance_fee_bps: u16,
    /// Where claimed protocol fees go: this key's token accounts.
    pub treasury: Pubkey,
    /// The position's `fee_owed` already accounted for, per token, so each fee is cut once.
    pub fee_seen_a: u64,
    pub fee_seen_b: u64,
    /// Protocol fees accrued and not yet claimed, in each token.
    pub protocol_fee_a: u64,
    pub protocol_fee_b: u64,
}

/// The highest withdrawal fee the authority may set: 1%.
pub const MAX_WITHDRAW_FEE_BPS: u16 = 100;
/// The highest performance fee: 20% of trading fees.
pub const MAX_PERFORMANCE_FEE_BPS: u16 = 2_000;

impl LiquidityVault {
    pub const SPACE: usize = 8 + 1 + 1 + 1 + 32 + 4 + 4 + 8 + 8 + 8 + 4 + 1 + 4 + 1 + 32 + 32 + 8 + 8 + 16 + 1 + 32 + 32 + 4 + 2 + 2 + 1 + 1 + 1
        + 2 + 2 + 32 + 8 + 8 + 8 + 8;

    /// Cuts the performance fee from whatever the position has earned since the last accrual.
    pub fn accrue_performance_fee(&mut self, fee_owed_a: u64, fee_owed_b: u64) {
        let cut = |earned: u64| (earned as u128 * self.performance_fee_bps as u128 / 10_000) as u64;
        let (new_a, new_b) = (fee_owed_a.saturating_sub(self.fee_seen_a), fee_owed_b.saturating_sub(self.fee_seen_b));
        self.protocol_fee_a = self.protocol_fee_a.saturating_add(cut(new_a));
        self.protocol_fee_b = self.protocol_fee_b.saturating_add(cut(new_b));
        self.fee_seen_a = fee_owed_a;
        self.fee_seen_b = fee_owed_b;
    }

    pub fn holders_value(&self, gross: u64, protocol: u64) -> Result<(u64, u64)> {
        use crate::errors::ZcryptError;
        let available = (gross as u128 + self.undeployed as u128)
            .checked_sub(self.owed_to_pool as u128)
            .ok_or_else(|| error!(ZcryptError::VaultNetOutOfRange))?;
        if available >= protocol as u128 {
            let deployed = available - protocol as u128;
            require!(deployed <= u64::MAX as u128, ZcryptError::VaultNetOutOfRange);
            return Ok((deployed as u64, 10_000));
        }
        Ok((0, (available * 10_000 / protocol as u128) as u64))
    }

    pub fn record_net_movement(&mut self, net_value: i64) -> Result<()> {
        use crate::errors::ZcryptError;
        let magnitude = net_value.unsigned_abs();
        let (grow, shrink) = if net_value >= 0 {
            (&mut self.undeployed, &mut self.owed_to_pool)
        } else {
            (&mut self.owed_to_pool, &mut self.undeployed)
        };
        let offset = magnitude.min(*shrink);
        *shrink -= offset;
        *grow = grow
            .checked_add(magnitude - offset)
            .ok_or_else(|| error!(ZcryptError::VaultNetOutOfRange))?;
        Ok(())
    }

    pub fn has_oracle(&self) -> bool {
        self.oracle_feed_a != [0; 32] && self.oracle_feed_b != [0; 32]
    }

    pub fn rate_for(&self, in_type: u8, out_type: u8) -> Result<u64> {
        if in_type == crate::constants::NOTE_TYPE_VALUE && out_type == self.vault_id {
            self.allocate_rate()
        } else if in_type == self.vault_id && out_type == crate::constants::NOTE_TYPE_VALUE {
            self.redeem_rate()
        } else {
            Err(error!(crate::errors::ZcryptError::InvalidVaultConversion))
        }
    }

    /// Applies a window's net: value in minus value out, shares minted minus shares burned.
    pub fn apply_net(&mut self, net_value: i64, net_shares: i64) -> Result<()> {
        use crate::errors::ZcryptError;
        let shares = self.total_shares as i128;
        let deployed = self.deployed as i128;
        let (dv, ds) = (net_value as i128, net_shares as i128);
        let fair = if shares == 0 || deployed == 0 {
            ds <= dv
        } else {
            let lhs = ds.checked_mul(deployed).ok_or_else(|| error!(ZcryptError::VaultNetOutOfRange))?;
            let rhs = dv.checked_mul(shares).ok_or_else(|| error!(ZcryptError::VaultNetOutOfRange))?;
            lhs <= rhs
        };
        require!(fair, ZcryptError::VaultNetDilutes);
        let after_shares = shares + ds;
        let after_deployed = deployed + dv;
        require!(
            (0..=u64::MAX as i128).contains(&after_shares) && (0..=u64::MAX as i128).contains(&after_deployed),
            ZcryptError::VaultNetOutOfRange
        );
        self.total_shares = after_shares as u64;
        self.deployed = after_deployed as u64;
        Ok(())
    }

    /// Shares minted per unit of value allocated, scaled by `VAULT_RATE_SCALE`.
    pub fn allocate_rate(&self) -> Result<u64> {
        if self.total_shares == 0 || self.deployed == 0 {
            return Ok(VAULT_RATE_SCALE as u64);
        }
        rate_of(self.total_shares as u128, self.deployed as u128)
    }

    pub fn redeem_rate(&self) -> Result<u64> {
        if self.total_shares == 0 {
            return Err(error!(crate::errors::ZcryptError::VaultHasNoShares));
        }
        let kept = 10_000u128 - self.withdraw_fee_bps.min(MAX_WITHDRAW_FEE_BPS) as u128;
        rate_of(self.deployed as u128 * kept, self.total_shares as u128 * 10_000)
    }
}

/// `numerator / denominator`, scaled.
fn rate_of(numerator: u128, denominator: u128) -> Result<u64> {
    let scaled = numerator
        .checked_mul(VAULT_RATE_SCALE)
        .and_then(|value| value.checked_div(denominator))
        .ok_or_else(|| error!(crate::errors::ZcryptError::VaultRateOutOfRange))?;
    if scaled == 0 || scaled > u64::MAX as u128 {
        return Err(error!(crate::errors::ZcryptError::VaultRateOutOfRange));
    }
    Ok(scaled as u64)
}
/// One allocation or redemption, awaiting the window that nets it.
#[account]
pub struct VaultOpRecord {
    /// This operation's first input nullifier — also the account's seed.
    pub nullifier_hash: [u8; 32],
    /// Who fronted the rent and gets it back when this is closed.
    pub payer: Pubkey,
    pub vault_id: u8,
    /// The note types this operation converted between.
    pub in_type: u8,
    pub out_type: u8,
    /// The rate the program derived and the proof was verified against.
    pub rate: u64,
    /// `Poseidon(sumIns, sumOuts, salt)` — the proof's amount digest.
    pub amount_digest: [u8; 32],
    pub created_at: i64,
    pub ephemeral_pubkey: [u8; X25519_PUBKEY_LEN],
    pub iv: [u8; AEAD_IV_LEN],
    pub tag: [u8; AEAD_TAG_LEN],
    pub ciphertext: Vec<u8>,
    pub bump: u8,
}

impl VaultOpRecord {
    pub const SPACE: usize = 8
        + 32
        + 32
        + 1
        + 1
        + 1
        + 8
        + 8
        + 32
        + X25519_PUBKEY_LEN
        + AEAD_IV_LEN
        + AEAD_TAG_LEN
        + (4 + JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN)
        + 1
        + 32;
}

#[cfg(test)]
mod vault_tests {
    use super::*;

    fn vault(total_shares: u64, deployed: u64) -> LiquidityVault {
        LiquidityVault {
            vault_id: 7,
            asset_id: 1,
            venue: 0,
            market: Pubkey::default(),
            tick_lower: -100,
            tick_upper: 100,
            total_shares,
            deployed,
            valued_at: 0,
            pending_ops: 0,
            sealed: false,
            window: 0,
            bump: 255,
            position: Pubkey::default(),
            position_mint: Pubkey::default(),
            undeployed: 0,
            owed_to_pool: 0,
            marked_sqrt_price: 0,
            asset_is_a: false,
            oracle_feed_a: [0; 32],
            oracle_feed_b: [0; 32],
            oracle_max_age_secs: 0,
            oracle_max_deviation_bps: 0,
            oracle_max_confidence_bps: 0,
            decimals_a: 0,
            decimals_b: 0,
            netted: false,
            withdraw_fee_bps: 0,
            performance_fee_bps: 0,
            treasury: Pubkey::default(),
            fee_seen_a: 0,
            fee_seen_b: 0,
            protocol_fee_a: 0,
            protocol_fee_b: 0,
        }
    }

    #[test]
    fn an_empty_vault_mints_one_share_per_unit() {
        assert_eq!(vault(0, 0).allocate_rate().unwrap(), VAULT_RATE_SCALE as u64);
        // And a vault that somehow has value but no shares behaves the same, rather than dividing by zero.
        assert_eq!(vault(0, 5_000).allocate_rate().unwrap(), VAULT_RATE_SCALE as u64);
    }

    #[test]
    fn a_vault_that_has_grown_mints_fewer_shares_per_unit() {
        let grown = vault(1_000, 1_250);
        assert_eq!(grown.allocate_rate().unwrap(), (VAULT_RATE_SCALE * 8 / 10) as u64);
        // And a share is worth 1.25 coming back out — the same two numbers the other way up.
        assert_eq!(grown.redeem_rate().unwrap(), (VAULT_RATE_SCALE * 125 / 100) as u64);
    }

    #[test]
    fn a_vault_that_has_lost_value_mints_more_shares_per_unit() {
        // Impermanent loss is not hidden from anyone: the rate says it.
        let shrunk = vault(1_000, 800);
        assert_eq!(shrunk.allocate_rate().unwrap(), (VAULT_RATE_SCALE * 125 / 100) as u64);
        assert_eq!(shrunk.redeem_rate().unwrap(), (VAULT_RATE_SCALE * 8 / 10) as u64);
    }

    #[test]
    fn redeeming_from_a_vault_with_no_shares_is_refused() {
        assert_eq!(
            vault(0, 0).redeem_rate().unwrap_err(),
            crate::errors::ZcryptError::VaultHasNoShares.into()
        );
    }

    #[test]
    fn a_rate_too_large_for_a_proof_is_refused() {
        // Enormous share count against a single unit of value.
        let absurd = vault(u64::MAX, 1);
        assert_eq!(
            absurd.allocate_rate().unwrap_err(),
            crate::errors::ZcryptError::VaultRateOutOfRange.into()
        );
    }

    #[test]
    fn an_honest_window_nets_at_an_awkward_price() {
        let mut v = vault(3_000_000, 7_000_001);
        let (ra, rr) = (v.allocate_rate().unwrap() as i128, v.redeem_rate().unwrap() as i128);
        let scale = VAULT_RATE_SCALE as i128;
        let (mut dv, mut ds) = (0i128, 0i128);
        for value in [1i128, 7, 1_000_003, 55_555] {
            dv += value;
            ds += value * ra / scale;
        }
        for burned in [2i128, 999_999, 13] {
            ds -= burned;
            dv -= burned * rr / scale;
        }
        v.apply_net(dv as i64, ds as i64).unwrap();
        // price_after ≥ price_before, cross-multiplied to stay exact
        assert!(
            (v.deployed as u128) * 3_000_000 >= 7_000_001u128 * v.total_shares as u128,
            "rounding keeps the price, or nudges it up"
        );
    }

    #[test]
    fn a_net_that_dilutes_is_refused() {
        // One share too many for the value that came in.
        let mut v = vault(1_000, 1_250);
        assert_eq!(
            v.apply_net(1_250, 1_001).unwrap_err(),
            crate::errors::ZcryptError::VaultNetDilutes.into()
        );
        // A redemption paid above the price: 1,000 shares out for 1,251.
        assert_eq!(
            v.apply_net(-1_251, -1_000).unwrap_err(),
            crate::errors::ZcryptError::VaultNetDilutes.into()
        );
        // And nothing moved.
        assert_eq!((v.total_shares, v.deployed), (1_000, 1_250));
    }

    #[test]
    fn the_first_window_prices_at_one_to_one() {
        let mut v = vault(0, 0);
        assert_eq!(
            v.apply_net(40_000, 40_001).unwrap_err(),
            crate::errors::ZcryptError::VaultNetDilutes.into()
        );
        v.apply_net(40_000, 40_000).unwrap();
        assert_eq!((v.total_shares, v.deployed), (40_000, 40_000));
    }

    #[test]
    fn a_net_cannot_take_more_than_there_is() {
        let mut v = vault(1_000, 1_000);
        assert_eq!(
            v.apply_net(-1_001, -1_001).unwrap_err(),
            crate::errors::ZcryptError::VaultNetOutOfRange.into()
        );
    }

    #[test]
    fn a_window_s_redemptions_are_paid_from_its_allocations_first() {
        let mut v = vault(0, 0);
        v.record_net_movement(40_000).unwrap();
        assert_eq!((v.undeployed, v.owed_to_pool), (40_000, 0));
        v.record_net_movement(-15_000).unwrap();
        assert_eq!((v.undeployed, v.owed_to_pool), (25_000, 0), "nothing crosses back yet");
        v.record_net_movement(-30_000).unwrap();
        assert_eq!((v.undeployed, v.owed_to_pool), (0, 5_000), "only the excess is owed");
    }

    /// Rounding toward zero favours the vault by at most one base unit.
    #[test]
    fn rounding_never_favours_the_individual() {
        let odd = vault(3, 7);
        let rate = odd.allocate_rate().unwrap() as u128;
        assert!(rate * 7 <= 3 * VAULT_RATE_SCALE, "allocating must not mint more than its share");
        let back = odd.redeem_rate().unwrap() as u128;
        assert!(back * 3 <= 7 * VAULT_RATE_SCALE, "redeeming must not take more than its share");
    }

    #[test]
    fn the_withdrawal_fee_stays_with_the_holders() {
        let mut v = vault(1_000_000, 1_000_000);
        v.withdraw_fee_bps = 10;
        let rate = v.redeem_rate().unwrap() as u128;
        assert_eq!(rate, VAULT_RATE_SCALE * 9_990 / 10_000, "0.1% off one-for-one");
        let paid = (400_000 * rate / VAULT_RATE_SCALE) as i64;
        v.apply_net(-paid, -400_000).unwrap();
        assert_eq!(v.deployed, 1_000_000 - 399_600);
        assert!(v.deployed as u128 * 1_000_000 > 1_000_000 * v.total_shares as u128, "the price rose");
        // Capped at 1% even if a stored value were above it.
        let mut even = vault(1_000_000, 1_000_000);
        even.withdraw_fee_bps = 60_000;
        assert_eq!(even.redeem_rate().unwrap() as u128, VAULT_RATE_SCALE * 9_900 / 10_000);
    }

    /// Each credited fee is cut once, and a collect starts the count again.
    #[test]
    fn the_performance_fee_is_cut_once_from_earnings_only() {
        let mut v = vault(0, 0);
        v.performance_fee_bps = 950;
        v.accrue_performance_fee(10_000, 2_000);
        assert_eq!((v.protocol_fee_a, v.protocol_fee_b), (950, 190));
        v.accrue_performance_fee(10_000, 2_000);
        assert_eq!((v.protocol_fee_a, v.protocol_fee_b), (950, 190), "nothing new, nothing cut");
        v.accrue_performance_fee(30_000, 2_000);
        assert_eq!(v.protocol_fee_a, 950 + 1_900);
        // Collected: Orca's count restarts at zero, and so does ours.
        v.fee_seen_a = 0;
        v.fee_seen_b = 0;
        v.accrue_performance_fee(1_000, 0);
        assert_eq!(v.protocol_fee_a, 950 + 1_900 + 95);
    }

    #[test]
    fn a_short_exit_is_paid_from_protocol_fees_before_anyone_else() {
        let mut v = vault(0, 0);
        v.owed_to_pool = 10_000;
        // Holds 10,030 all told, 50 of it the protocol's: 20 short.
        let (deployed, kept) = v.holders_value(10_030, 50).unwrap();
        assert_eq!(deployed, 0);
        assert_eq!(kept, 30 * 10_000 / 50, "the protocol keeps the 30 left");
        // Covered: the holders get everything but the protocol's share.
        assert_eq!(v.holders_value(10_100, 50).unwrap(), (50, 10_000));
        // Short even of the pool: still refused, as it must be.
        assert!(v.holders_value(9_000, 50).is_err());
    }
}
