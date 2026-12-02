use anchor_lang::prelude::*;

use crate::errors::SolBridgeError;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct TierLimitsConfig {
    pub max_outstanding: u64,
    pub max_outflow_per_window: u64,
    pub window_seconds: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TierLimits {
    pub max_outstanding: u64,
    pub max_outflow_per_window: u64,
    pub window_seconds: i64,
    pub outstanding: u64,
    pub window_start: i64,
    pub window_outflow: u64,
}

impl TierLimits {
    pub const SPACE: usize = 8 * 6;

    pub fn new(config: TierLimitsConfig) -> Result<Self> {
        let mut limits = Self::default();
        limits.configure(config)?;
        Ok(limits)
    }

    /// Replaces the limits and keeps the running totals.
    pub fn configure(&mut self, config: TierLimitsConfig) -> Result<()> {
        require!(
            config.max_outstanding > 0 && config.max_outflow_per_window > 0 && config.window_seconds > 0,
            SolBridgeError::InvalidTierLimits
        );
        self.max_outstanding = config.max_outstanding;
        self.max_outflow_per_window = config.max_outflow_per_window;
        self.window_seconds = config.window_seconds;
        Ok(())
    }

    pub fn record_deposit(&mut self, amount: u64) -> Result<()> {
        self.outstanding = self
            .outstanding
            .checked_add(amount)
            .filter(|total| *total <= self.max_outstanding)
            .ok_or_else(|| error!(SolBridgeError::TierDepositCapReached))?;
        Ok(())
    }

    pub fn record_spend(&mut self, amount: u64, now: i64) -> Result<()> {
        if now >= self.window_start.saturating_add(self.window_seconds) {
            self.window_start = now;
            self.window_outflow = 0;
        }
        let outflow = self
            .window_outflow
            .checked_add(amount)
            .filter(|total| *total <= self.max_outflow_per_window)
            .ok_or_else(|| error!(SolBridgeError::TierWithdrawalLimitReached))?;
        let outstanding = self
            .outstanding
            .checked_sub(amount)
            .ok_or_else(|| error!(SolBridgeError::PoolAccountingMismatch))?;
        self.window_outflow = outflow;
        self.outstanding = outstanding;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600;
    const START: i64 = 1_800_000_000;

    fn limits(max_outstanding: u64, max_outflow_per_window: u64) -> TierLimits {
        TierLimits::new(TierLimitsConfig { max_outstanding, max_outflow_per_window, window_seconds: HOUR }).unwrap()
    }

    #[test]
    fn rejects_zero_limits() {
        for config in [
            TierLimitsConfig { max_outstanding: 0, max_outflow_per_window: 1, window_seconds: 1 },
            TierLimitsConfig { max_outstanding: 1, max_outflow_per_window: 0, window_seconds: 1 },
            TierLimitsConfig { max_outstanding: 1, max_outflow_per_window: 1, window_seconds: 0 },
        ] {
            assert_eq!(TierLimits::new(config).unwrap_err(), SolBridgeError::InvalidTierLimits.into());
        }
    }

    #[test]
    fn deposits_stop_at_the_cap() {
        let mut tier = limits(30, u64::MAX);
        tier.record_deposit(10).unwrap();
        tier.record_deposit(10).unwrap();
        tier.record_deposit(10).unwrap();
        assert_eq!(tier.record_deposit(10).unwrap_err(), SolBridgeError::TierDepositCapReached.into());
        assert_eq!(tier.outstanding, 30);
    }

    #[test]
    fn a_spend_frees_room_under_the_cap() {
        let mut tier = limits(20, u64::MAX);
        tier.record_deposit(10).unwrap();
        tier.record_deposit(10).unwrap();
        tier.record_spend(10, START).unwrap();
        tier.record_deposit(10).unwrap();
        assert_eq!(tier.outstanding, 20);
    }

    #[test]
    fn outflow_is_limited_per_window_and_resets_after_it() {
        let mut tier = limits(u64::MAX, 20);
        for _ in 0..4 {
            tier.record_deposit(10).unwrap();
        }
        tier.record_spend(10, START).unwrap();
        tier.record_spend(10, START + 10).unwrap();
        assert_eq!(
            tier.record_spend(10, START + HOUR - 1).unwrap_err(),
            SolBridgeError::TierWithdrawalLimitReached.into()
        );
        tier.record_spend(10, START + HOUR).unwrap();
        assert_eq!(tier.window_start, START + HOUR);
        assert_eq!(tier.window_outflow, 10);
        assert_eq!(tier.outstanding, 10);
    }

    #[test]
    fn a_spend_beyond_what_was_deposited_is_refused() {
        let mut tier = limits(u64::MAX, u64::MAX);
        tier.record_deposit(10).unwrap();
        assert_eq!(tier.record_spend(20, START).unwrap_err(), SolBridgeError::PoolAccountingMismatch.into());
    }

    #[test]
    fn reconfiguring_keeps_running_totals() {
        let mut tier = limits(100, 100);
        tier.record_deposit(50).unwrap();
        tier.record_spend(20, START).unwrap();
        tier.configure(TierLimitsConfig { max_outstanding: 10, max_outflow_per_window: 5, window_seconds: HOUR }).unwrap();
        assert_eq!((tier.outstanding, tier.window_outflow), (30, 20));
        assert_eq!(tier.record_deposit(1).unwrap_err(), SolBridgeError::TierDepositCapReached.into());
    }
}
