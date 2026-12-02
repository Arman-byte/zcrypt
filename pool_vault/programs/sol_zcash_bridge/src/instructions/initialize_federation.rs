use anchor_lang::prelude::*;

use crate::constants::FEDERATION_SEED;
use crate::errors::SolBridgeError;
use crate::program::SolZcashBridge;
use crate::state::SolFederationConfig;

/// Creates the singleton federation config.
#[derive(Accounts)]
pub struct InitializeFederation<'info> {
    /// Must be the program's upgrade authority (checked on `program_data`).
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        init,
        payer = payer,
        space = SolFederationConfig::SPACE,
        seeds = [FEDERATION_SEED],
        bump,
    )]
    pub federation_config: Account<'info, SolFederationConfig>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, SolZcashBridge>,

    #[account(
        constraint = program_data.upgrade_authority_address == Some(payer.key()) @ SolBridgeError::NotUpgradeAuthority,
    )]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

/// `authority` and `operator` are the two roles described on `SolFederationConfig`, and must differ.
pub fn handler(
    ctx: Context<InitializeFederation>,
    authority: Pubkey,
    operator: Pubkey,
    compliance_viewing_pubkey: [u8; 32],
) -> Result<()> {
    SolFederationConfig::require_distinct_roles(&authority, &operator)?;

    let federation_config = &mut ctx.accounts.federation_config;
    federation_config.authority = authority;
    federation_config.operator = operator;
    federation_config.pending_authority = Pubkey::default();
    federation_config.paused = false;
    federation_config.compliance_viewing_pubkey = compliance_viewing_pubkey;
    federation_config.bump = ctx.bumps.federation_config;
    Ok(())
}
