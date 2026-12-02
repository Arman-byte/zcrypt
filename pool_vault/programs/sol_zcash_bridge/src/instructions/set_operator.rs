use anchor_lang::prelude::*;

use crate::constants::FEDERATION_SEED;
use crate::state::SolFederationConfig;

#[derive(Accounts)]
pub struct SetOperator<'info> {
    #[account(
        mut,
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        has_one = authority,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    pub authority: Signer<'info>,
}

pub fn handler(ctx: Context<SetOperator>, operator: Pubkey) -> Result<()> {
    let federation_config = &mut ctx.accounts.federation_config;
    SolFederationConfig::require_distinct_roles(&federation_config.authority, &operator)?;
    federation_config.operator = operator;
    Ok(())
}
