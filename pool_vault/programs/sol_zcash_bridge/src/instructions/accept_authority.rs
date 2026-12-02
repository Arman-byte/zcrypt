use anchor_lang::prelude::*;

use crate::constants::FEDERATION_SEED;
use crate::errors::SolBridgeError;
use crate::state::SolFederationConfig;

/// Step two of the admin handover: the proposed key signs to take the role.
#[derive(Accounts)]
pub struct AcceptAuthority<'info> {
    #[account(
        mut,
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = federation_config.pending_authority != Pubkey::default() @ SolBridgeError::NotPendingAuthority,
        constraint = federation_config.pending_authority == new_authority.key() @ SolBridgeError::NotPendingAuthority,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    pub new_authority: Signer<'info>,
}

pub fn handler(ctx: Context<AcceptAuthority>) -> Result<()> {
    let federation_config = &mut ctx.accounts.federation_config;
    // Re-checked here because the operator may have changed since the proposal.
    SolFederationConfig::require_distinct_roles(&federation_config.pending_authority, &federation_config.operator)?;
    federation_config.authority = federation_config.pending_authority;
    federation_config.pending_authority = Pubkey::default();
    Ok(())
}
