use anchor_lang::prelude::*;

use crate::constants::FEDERATION_SEED;
use crate::errors::SolBridgeError;
use crate::state::SolFederationConfig;

/// Circuit breaker: the authority or operator can pause; only the authority can unpause.
#[derive(Accounts)]
pub struct SetPaused<'info> {
    #[account(
        mut,
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    /// The authority, or the operator when pausing.
    pub caller: Signer<'info>,
}

pub fn handler(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
    let federation_config = &mut ctx.accounts.federation_config;
    let caller = ctx.accounts.caller.key();
    let is_authority = caller == federation_config.authority;
    require!(
        is_authority || caller == federation_config.operator,
        SolBridgeError::NotFederationRole
    );
    require!(paused || is_authority, SolBridgeError::OnlyAuthorityCanUnpause);
    federation_config.paused = paused;
    Ok(())
}
