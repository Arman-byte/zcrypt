use anchor_lang::prelude::*;

use crate::constants::FEDERATION_SEED;
use crate::state::SolFederationConfig;

/// Authority-only, step one of handing the admin role over (e.g. to a multisig).
#[derive(Accounts)]
pub struct ProposeAuthority<'info> {
    #[account(
        mut,
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        has_one = authority,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    pub authority: Signer<'info>,
}

pub fn handler(ctx: Context<ProposeAuthority>, new_authority: Pubkey) -> Result<()> {
    let federation_config = &mut ctx.accounts.federation_config;
    if new_authority != Pubkey::default() {
        SolFederationConfig::require_distinct_roles(&new_authority, &federation_config.operator)?;
    }
    federation_config.pending_authority = new_authority;
    Ok(())
}
