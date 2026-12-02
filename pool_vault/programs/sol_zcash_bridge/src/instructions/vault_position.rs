use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::associated_token::{get_associated_token_address, AssociatedToken};
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

use crate::constants::{FEDERATION_SEED, LIQUIDITY_VAULT_SEED, SPL_POOL_ASSET_SEED, SPL_POOL_ASSET_VAULT_SEED};
use crate::errors::SolBridgeError;
use crate::orca::{self, LiquidityAccounts, SwapAccounts, WhirlpoolView, WHIRLPOOL_PROGRAM_ID};
use crate::pyth;
use crate::state::{LiquidityVault, SolFederationConfig, SplPoolAsset};

pub const MAX_SQRT_PRICE_DRIFT_BPS: u128 = 50;

pub const MAX_SWAP_LOSS_BPS: u128 = 100;

const VENUE_ORCA: u8 = 0;

fn vault_seeds(vault: &LiquidityVault) -> [Vec<u8>; 3] {
    [LIQUIDITY_VAULT_SEED.to_vec(), vec![vault.vault_id], vec![vault.bump]]
}

fn signed<T>(vault: &LiquidityVault, run: impl FnOnce(&[&[&[u8]]]) -> Result<T>) -> Result<T> {
    let seeds = vault_seeds(vault);
    let refs: [&[u8]; 3] = [&seeds[0], &seeds[1], &seeds[2]];
    run(&[&refs])
}

/// Refuses a pool price more than `MAX_SQRT_PRICE_DRIFT_BPS` from the mark's.
fn check_drift(vault: &LiquidityVault, pool: &WhirlpoolView) -> Result<()> {
    let marked = vault.marked_sqrt_price;
    require!(marked > 0, SolBridgeError::VaultPriceOutOfBounds);
    let drift = pool.sqrt_price.abs_diff(marked);
    require!(
        drift.saturating_mul(10_000) <= marked.saturating_mul(MAX_SQRT_PRICE_DRIFT_BPS),
        SolBridgeError::VaultPriceOutOfBounds
    );
    Ok(())
}

/// Opens the vault's one position, on its market and its range, owned by the vault PDA.
#[derive(Accounts)]
pub struct OpenVaultPosition<'info> {
    #[account(mut, address = federation_config.operator @ SolBridgeError::NotFederationRole)]
    pub operator: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
    )]
    pub federation_config: Box<Account<'info, SolFederationConfig>>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
        constraint = liquidity_vault.position == Pubkey::default() @ SolBridgeError::VaultPositionExists,
        constraint = liquidity_vault.venue == VENUE_ORCA @ SolBridgeError::VaultPositionMismatch,
        constraint = liquidity_vault.has_oracle() @ SolBridgeError::VaultOracleInvalid,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    #[account(
        seeds = [SPL_POOL_ASSET_SEED, &[liquidity_vault.asset_id]],
        bump = spl_pool_asset.bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    /// CHECK: the vault's market, fixed at creation; read by `orca::read_whirlpool`.
    #[account(address = liquidity_vault.market @ SolBridgeError::VaultPositionMismatch)]
    pub whirlpool: UncheckedAccount<'info>,

    /// A fresh keypair: the position NFT's mint. Orca creates it.
    #[account(mut)]
    pub position_mint: Signer<'info>,

    /// CHECK: Orca's Position PDA for `position_mint`; checked below and created by Orca.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,

    /// CHECK: the vault PDA's token account for the NFT; checked below and created by Orca.
    #[account(mut)]
    pub position_token_account: UncheckedAccount<'info>,

    pub mint_a: Box<Account<'info, Mint>>,
    pub mint_b: Box<Account<'info, Mint>>,

    /// The vault's own balances of the pair — where tokens wait between the pool and the position.
    #[account(
        init_if_needed,
        payer = operator,
        associated_token::mint = mint_a,
        associated_token::authority = liquidity_vault,
    )]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed,
        payer = operator,
        associated_token::mint = mint_b,
        associated_token::authority = liquidity_vault,
    )]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,

    /// CHECK: Orca's program.
    #[account(address = WHIRLPOOL_PROGRAM_ID)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn open_handler(ctx: Context<OpenVaultPosition>) -> Result<()> {
    let pool = orca::read_whirlpool(&ctx.accounts.whirlpool)?;
    require_keys_eq!(ctx.accounts.mint_a.key(), pool.token_mint_a, SolBridgeError::VaultPositionMismatch);
    require_keys_eq!(ctx.accounts.mint_b.key(), pool.token_mint_b, SolBridgeError::VaultPositionMismatch);
    let asset = ctx.accounts.spl_pool_asset.mint;
    require!(
        asset == pool.token_mint_a || asset == pool.token_mint_b,
        SolBridgeError::VaultPositionMismatch
    );

    let vault_key = ctx.accounts.liquidity_vault.key();
    let mint_key = ctx.accounts.position_mint.key();
    let (position, bump) = orca::position_address(&mint_key);
    require_keys_eq!(ctx.accounts.position.key(), position, SolBridgeError::VaultPositionMismatch);
    require_keys_eq!(
        ctx.accounts.position_token_account.key(),
        get_associated_token_address(&vault_key, &mint_key),
        SolBridgeError::VaultPositionMismatch
    );

    let vault = &ctx.accounts.liquidity_vault;
    let ix = orca::open_position_ix(
        ctx.accounts.operator.key(),
        vault_key,
        position,
        bump,
        mint_key,
        ctx.accounts.position_token_account.key(),
        ctx.accounts.whirlpool.key(),
        vault.tick_lower,
        vault.tick_upper,
    );
    anchor_lang::solana_program::program::invoke(
        &ix,
        &[
            ctx.accounts.operator.to_account_info(),
            ctx.accounts.liquidity_vault.to_account_info(),
            ctx.accounts.position.to_account_info(),
            ctx.accounts.position_mint.to_account_info(),
            ctx.accounts.position_token_account.to_account_info(),
            ctx.accounts.whirlpool.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            ctx.accounts.rent.to_account_info(),
            ctx.accounts.associated_token_program.to_account_info(),
            ctx.accounts.whirlpool_program.to_account_info(),
        ],
    )?;

    let vault = &mut ctx.accounts.liquidity_vault;
    vault.position = position;
    vault.position_mint = mint_key;
    // No reference price yet: the first one comes from a mark, which is held to the oracle.
    vault.marked_sqrt_price = 0;
    vault.asset_is_a = asset == pool.token_mint_a;
    vault.decimals_a = ctx.accounts.mint_a.decimals;
    vault.decimals_b = ctx.accounts.mint_b.decimals;
    Ok(())
}

/// The pool's token vault and the vault's own account for the same token.
#[derive(Accounts)]
pub struct VaultTransfer<'info> {
    #[account(address = federation_config.operator @ SolBridgeError::NotFederationRole)]
    pub operator: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
    )]
    pub federation_config: Box<Account<'info, SolFederationConfig>>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    #[account(
        seeds = [SPL_POOL_ASSET_SEED, &[liquidity_vault.asset_id]],
        bump = spl_pool_asset.bump,
    )]
    pub spl_pool_asset: Box<Account<'info, SplPoolAsset>>,

    #[account(mut, seeds = [SPL_POOL_ASSET_VAULT_SEED, &[liquidity_vault.asset_id]], bump)]
    pub pool_token_vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        associated_token::mint = spl_pool_asset.mint,
        associated_token::authority = liquidity_vault,
    )]
    pub vault_asset_account: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn pull_handler(ctx: Context<VaultTransfer>, amount: u64) -> Result<()> {
    let vault = &mut ctx.accounts.liquidity_vault;
    require!(amount <= vault.undeployed, SolBridgeError::VaultTransferExceedsNet);
    vault.undeployed -= amount;

    let asset_id = [ctx.accounts.spl_pool_asset.asset_id];
    let asset_seeds: &[&[u8]] = &[SPL_POOL_ASSET_SEED, &asset_id, &[ctx.accounts.spl_pool_asset.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.pool_token_vault.to_account_info(),
                to: ctx.accounts.vault_asset_account.to_account_info(),
                authority: ctx.accounts.spl_pool_asset.to_account_info(),
            },
            &[asset_seeds],
        ),
        amount,
    )
}

pub fn push_handler(ctx: Context<VaultTransfer>, amount: u64) -> Result<()> {
    let vault = &mut ctx.accounts.liquidity_vault;
    require!(amount <= vault.owed_to_pool, SolBridgeError::VaultTransferExceedsNet);
    vault.owed_to_pool -= amount;

    let vault_ref = &ctx.accounts.liquidity_vault;
    signed(vault_ref, |seeds| {
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault_asset_account.to_account_info(),
                    to: ctx.accounts.pool_token_vault.to_account_info(),
                    authority: ctx.accounts.liquidity_vault.to_account_info(),
                },
                seeds,
            ),
            amount,
        )
    })
}

/// Everything a position operation touches.
#[derive(Accounts)]
pub struct VaultPositionOp<'info> {
    #[account(address = federation_config.operator @ SolBridgeError::NotFederationRole)]
    pub operator: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
    )]
    pub federation_config: Box<Account<'info, SolFederationConfig>>,

    // Mutable for the fee accrual a decrease or collect records.
    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
        constraint = liquidity_vault.position != Pubkey::default() @ SolBridgeError::VaultHasNoPosition,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    /// CHECK: the vault's market.
    #[account(mut, address = liquidity_vault.market @ SolBridgeError::VaultPositionMismatch)]
    pub whirlpool: UncheckedAccount<'info>,

    /// CHECK: the vault's position.
    #[account(mut, address = liquidity_vault.position @ SolBridgeError::VaultPositionMismatch)]
    pub position: UncheckedAccount<'info>,

    /// CHECK: the vault PDA's token account holding the position NFT; checked below.
    pub position_token_account: UncheckedAccount<'info>,

    #[account(mut, token::authority = liquidity_vault)]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::authority = liquidity_vault)]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,

    /// CHECK: the pool's token vault for A; checked against the pool below and by Orca.
    #[account(mut)]
    pub pool_vault_a: UncheckedAccount<'info>,
    /// CHECK: the pool's token vault for B; checked against the pool below and by Orca.
    #[account(mut)]
    pub pool_vault_b: UncheckedAccount<'info>,

    /// CHECK: the tick arrays holding the position's two bounds; Orca checks them.
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: as above.
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,

    /// CHECK: Orca's program.
    #[account(address = WHIRLPOOL_PROGRAM_ID)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

impl<'info> VaultPositionOp<'info> {
    /// Reads the pool and confirms every account names the vault's own.
    fn check(&self) -> Result<WhirlpoolView> {
        let pool = orca::read_whirlpool(&self.whirlpool)?;
        require_keys_eq!(self.vault_token_a.mint, pool.token_mint_a, SolBridgeError::VaultPositionMismatch);
        require_keys_eq!(self.vault_token_b.mint, pool.token_mint_b, SolBridgeError::VaultPositionMismatch);
        require_keys_eq!(self.pool_vault_a.key(), pool.token_vault_a, SolBridgeError::VaultPositionMismatch);
        require_keys_eq!(self.pool_vault_b.key(), pool.token_vault_b, SolBridgeError::VaultPositionMismatch);
        require_keys_eq!(
            self.position_token_account.key(),
            get_associated_token_address(&self.liquidity_vault.key(), &self.liquidity_vault.position_mint),
            SolBridgeError::VaultPositionMismatch
        );
        Ok(pool)
    }

    fn liquidity_accounts(&self) -> LiquidityAccounts {
        LiquidityAccounts {
            whirlpool: self.whirlpool.key(),
            position_authority: self.liquidity_vault.key(),
            position: self.position.key(),
            position_token_account: self.position_token_account.key(),
            token_owner_account_a: self.vault_token_a.key(),
            token_owner_account_b: self.vault_token_b.key(),
            token_vault_a: self.pool_vault_a.key(),
            token_vault_b: self.pool_vault_b.key(),
            tick_array_lower: self.tick_array_lower.key(),
            tick_array_upper: self.tick_array_upper.key(),
        }
    }

    fn infos(&self) -> Vec<AccountInfo<'info>> {
        vec![
            self.whirlpool.to_account_info(),
            self.token_program.to_account_info(),
            self.liquidity_vault.to_account_info(),
            self.position.to_account_info(),
            self.position_token_account.to_account_info(),
            self.vault_token_a.to_account_info(),
            self.vault_token_b.to_account_info(),
            self.pool_vault_a.to_account_info(),
            self.pool_vault_b.to_account_info(),
            self.tick_array_lower.to_account_info(),
            self.tick_array_upper.to_account_info(),
            self.whirlpool_program.to_account_info(),
        ]
    }

    /// The vault's two loose balances, valued at the marked price.
    fn loose_value(&mut self, asset_is_a: bool) -> Result<u64> {
        self.vault_token_a.reload()?;
        self.vault_token_b.reload()?;
        orca::value_in_asset(
            self.vault_token_a.amount as u128,
            self.vault_token_b.amount as u128,
            self.liquidity_vault.marked_sqrt_price,
            asset_is_a,
        )
    }
}

/// Puts the vault's loose tokens into the position.
pub fn increase_handler(ctx: Context<VaultPositionOp>, liquidity: u128, max_a: u64, max_b: u64) -> Result<()> {
    let pool = ctx.accounts.check()?;
    check_drift(&ctx.accounts.liquidity_vault, &pool)?;
    let ix = orca::increase_liquidity_ix(&ctx.accounts.liquidity_accounts(), liquidity, max_a, max_b);
    let infos = ctx.accounts.infos();
    signed(&ctx.accounts.liquidity_vault, |seeds| Ok(invoke_signed(&ix, &infos, seeds)?))
}

pub fn decrease_handler(ctx: Context<VaultPositionOp>, liquidity: u128, min_a: u64, min_b: u64) -> Result<()> {
    let pool = ctx.accounts.check()?;
    check_drift(&ctx.accounts.liquidity_vault, &pool)?;
    let accounts = ctx.accounts.liquidity_accounts();
    let decrease = orca::decrease_liquidity_ix(&accounts, liquidity, min_a, min_b);
    let infos = ctx.accounts.infos();
    signed(&ctx.accounts.liquidity_vault, |seeds| Ok(invoke_signed(&decrease, &infos, seeds)?))?;
    accrue_and_collect(ctx.accounts)
}

fn accrue_and_collect(accounts: &mut VaultPositionOp) -> Result<()> {
    let position = orca::read_position(&accounts.position)?;
    accounts.liquidity_vault.accrue_performance_fee(position.fee_owed_a, position.fee_owed_b);
    let collect = orca::collect_fees_ix(&accounts.liquidity_accounts());
    let infos = accounts.infos();
    signed(&accounts.liquidity_vault, |seeds| Ok(invoke_signed(&collect, &infos, seeds)?))?;
    accounts.liquidity_vault.fee_seen_a = 0;
    accounts.liquidity_vault.fee_seen_b = 0;
    Ok(())
}

pub fn collect_handler(ctx: Context<VaultPositionOp>) -> Result<()> {
    ctx.accounts.check()?;
    let accounts = ctx.accounts.liquidity_accounts();
    let update = orca::update_fees_and_rewards_ix(
        accounts.whirlpool,
        accounts.position,
        accounts.tick_array_lower,
        accounts.tick_array_upper,
    );
    let infos = ctx.accounts.infos();
    signed(&ctx.accounts.liquidity_vault, |seeds| Ok(invoke_signed(&update, &infos, seeds)?))?;
    accrue_and_collect(ctx.accounts)
}

pub fn swap_handler<'info>(
    ctx: Context<'_, '_, 'info, 'info, VaultPositionOp<'info>>,
    amount: u64,
    min_out: u64,
    sqrt_price_limit: u128,
    a_to_b: bool,
) -> Result<()> {
    let pool = ctx.accounts.check()?;
    check_drift(&ctx.accounts.liquidity_vault, &pool)?;
    require!(ctx.remaining_accounts.len() == 4, SolBridgeError::VaultPositionMismatch);

    let asset_is_a = ctx.accounts.liquidity_vault.asset_is_a;
    let spent = if a_to_b {
        orca::value_in_asset(amount as u128, 0, ctx.accounts.liquidity_vault.marked_sqrt_price, asset_is_a)?
    } else {
        orca::value_in_asset(0, amount as u128, ctx.accounts.liquidity_vault.marked_sqrt_price, asset_is_a)?
    };
    let before = ctx.accounts.loose_value(asset_is_a)?;

    let r = ctx.remaining_accounts;
    let accounts = SwapAccounts {
        token_authority: ctx.accounts.liquidity_vault.key(),
        whirlpool: ctx.accounts.whirlpool.key(),
        token_owner_account_a: ctx.accounts.vault_token_a.key(),
        token_vault_a: ctx.accounts.pool_vault_a.key(),
        token_owner_account_b: ctx.accounts.vault_token_b.key(),
        token_vault_b: ctx.accounts.pool_vault_b.key(),
        tick_arrays: [r[0].key(), r[1].key(), r[2].key()],
        oracle: r[3].key(),
    };
    let ix = orca::swap_ix(&accounts, amount, min_out, sqrt_price_limit, a_to_b);
    let mut infos = ctx.accounts.infos();
    infos.extend(r.iter().cloned());
    signed(&ctx.accounts.liquidity_vault, |seeds| Ok(invoke_signed(&ix, &infos, seeds)?))?;

    let after = ctx.accounts.loose_value(asset_is_a)?;
    let allowed = (spent as u128 * MAX_SWAP_LOSS_BPS / 10_000) as u64;
    require!(after.saturating_add(allowed) >= before, SolBridgeError::VaultValueLost);
    Ok(())
}

#[derive(Accounts)]
pub struct MarkLiquidityVault<'info> {
    #[account(address = federation_config.operator @ SolBridgeError::NotFederationRole)]
    pub operator: Signer<'info>,

    #[account(
        seeds = [FEDERATION_SEED],
        bump = federation_config.bump,
        constraint = !federation_config.paused @ SolBridgeError::BridgePaused,
    )]
    pub federation_config: Box<Account<'info, SolFederationConfig>>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
        constraint = !liquidity_vault.sealed || liquidity_vault.netted @ SolBridgeError::VaultWindowSealed,
        constraint = liquidity_vault.pending_ops == 0 @ SolBridgeError::VaultOpsPending,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    /// CHECK: the vault's market, when it holds a position.
    pub whirlpool: Option<UncheckedAccount<'info>>,
    /// CHECK: the vault's position, when it holds one.
    pub position: Option<UncheckedAccount<'info>>,
    pub vault_token_a: Option<Box<Account<'info, TokenAccount>>>,
    pub vault_token_b: Option<Box<Account<'info, TokenAccount>>>,
    /// CHECK: Pyth's price for the pool's token A; read by `pyth::read_price`.
    pub oracle_a: Option<UncheckedAccount<'info>>,
    /// CHECK: as above, token B.
    pub oracle_b: Option<UncheckedAccount<'info>>,
}

pub fn mark_handler(ctx: Context<MarkLiquidityVault>, min_sqrt_price: u128, max_sqrt_price: u128) -> Result<()> {
    let accounts = &ctx.accounts;
    let vault_key = accounts.liquidity_vault.key();
    let vault = &accounts.liquidity_vault;

    let mut fees_owed = (0u64, 0u64);
    let (held, sqrt_price) = if vault.position == Pubkey::default() {
        (0u64, 0u128)
    } else {
        let (whirlpool, position, token_a, token_b) = match (
            &accounts.whirlpool,
            &accounts.position,
            &accounts.vault_token_a,
            &accounts.vault_token_b,
        ) {
            (Some(w), Some(p), Some(a), Some(b)) => (w, p, a, b),
            _ => return Err(error!(SolBridgeError::VaultPositionMismatch)),
        };
        require_keys_eq!(whirlpool.key(), vault.market, SolBridgeError::VaultPositionMismatch);
        require_keys_eq!(position.key(), vault.position, SolBridgeError::VaultPositionMismatch);
        let pool = orca::read_whirlpool(whirlpool)?;
        let held_position = orca::read_position(position)?;
        require_keys_eq!(held_position.whirlpool, vault.market, SolBridgeError::VaultPositionMismatch);
        for (account, mint) in [(token_a, pool.token_mint_a), (token_b, pool.token_mint_b)] {
            require_keys_eq!(
                account.key(),
                get_associated_token_address(&vault_key, &mint),
                SolBridgeError::VaultPositionMismatch
            );
        }
        require!(
            (min_sqrt_price..=max_sqrt_price).contains(&pool.sqrt_price),
            SolBridgeError::VaultPriceOutOfBounds
        );

        // ★ The pool's price is the one the operator chose the moment of; the oracle's is not.
        let (oracle_a, oracle_b) = match (&accounts.oracle_a, &accounts.oracle_b) {
            (Some(a), Some(b)) => (a, b),
            _ => return Err(error!(SolBridgeError::VaultOracleInvalid)),
        };
        require!(vault.has_oracle(), SolBridgeError::VaultOracleInvalid);
        let now = Clock::get()?.unix_timestamp;
        let price_a = pyth::read_price(
            oracle_a,
            &vault.oracle_feed_a,
            now,
            vault.oracle_max_age_secs,
            vault.oracle_max_confidence_bps,
        )?;
        let price_b = pyth::read_price(
            oracle_b,
            &vault.oracle_feed_b,
            now,
            vault.oracle_max_age_secs,
            vault.oracle_max_confidence_bps,
        )?;
        require!(
            pyth::pool_matches_oracle(
                pool.sqrt_price,
                &price_a,
                &price_b,
                vault.decimals_a,
                vault.decimals_b,
                vault.oracle_max_deviation_bps
            )?,
            SolBridgeError::VaultPriceDeviatesFromOracle
        );

        let (in_a, in_b) = orca::position_amounts(
            held_position.liquidity,
            pool.sqrt_price,
            orca::sqrt_price_from_tick(held_position.tick_lower_index)?,
            orca::sqrt_price_from_tick(held_position.tick_upper_index)?,
        );
        let a = in_a + held_position.fee_owed_a as u128 + token_a.amount as u128;
        let b = in_b + held_position.fee_owed_b as u128 + token_b.amount as u128;
        fees_owed = (held_position.fee_owed_a, held_position.fee_owed_b);
        (orca::value_in_asset(a, b, pool.sqrt_price, vault.asset_is_a)?, pool.sqrt_price)
    };

    let vault = &mut ctx.accounts.liquidity_vault;
    vault.accrue_performance_fee(fees_owed.0, fees_owed.1);
    let protocol = if sqrt_price > 0 {
        orca::value_in_asset(vault.protocol_fee_a as u128, vault.protocol_fee_b as u128, sqrt_price, vault.asset_is_a)?
    } else {
        0
    };
    let (deployed, kept_bps) = vault.holders_value(held, protocol)?;
    if kept_bps < 10_000 {
        vault.protocol_fee_a = (vault.protocol_fee_a as u128 * kept_bps as u128 / 10_000) as u64;
        vault.protocol_fee_b = (vault.protocol_fee_b as u128 * kept_bps as u128 / 10_000) as u64;
    }
    vault.deployed = deployed;
    vault.valued_at = Clock::get()?.unix_timestamp;
    if sqrt_price > 0 {
        vault.marked_sqrt_price = sqrt_price;
    }
    // Refuse a mark no proof could use rather than strand every holder.
    let _ = vault.allocate_rate()?;
    // A netted window reopens here, at a price that already includes moving its net.
    vault.sealed = false;
    vault.netted = false;
    emit!(VaultMarked { vault_id: vault.vault_id, deployed, held, sqrt_price });
    Ok(())
}

/// Emitted by every mark.
#[event]
pub struct VaultMarked {
    pub vault_id: u8,
    pub deployed: u64,
    pub held: u64,
    pub sqrt_price: u128,
}

#[derive(Accounts)]
pub struct ClaimProtocolFees<'info> {
    #[account(address = federation_config.operator @ SolBridgeError::NotFederationRole)]
    pub operator: Signer<'info>,

    #[account(seeds = [FEDERATION_SEED], bump = federation_config.bump)]
    pub federation_config: Box<Account<'info, SolFederationConfig>>,

    #[account(
        mut,
        seeds = [LIQUIDITY_VAULT_SEED, &[liquidity_vault.vault_id]],
        bump = liquidity_vault.bump,
        constraint = !liquidity_vault.sealed @ SolBridgeError::VaultWindowSealed,
        constraint = liquidity_vault.treasury != Pubkey::default() @ SolBridgeError::NotFederationRole,
    )]
    pub liquidity_vault: Box<Account<'info, LiquidityVault>>,

    #[account(mut, token::authority = liquidity_vault)]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::authority = liquidity_vault)]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,

    #[account(mut, token::authority = liquidity_vault.treasury, token::mint = vault_token_a.mint)]
    pub treasury_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::authority = liquidity_vault.treasury, token::mint = vault_token_b.mint)]
    pub treasury_token_b: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn claim_protocol_fees_handler(ctx: Context<ClaimProtocolFees>) -> Result<()> {
    let vault_key = ctx.accounts.liquidity_vault.key();
    // The vault's own loose accounts, not any account it happens to own.
    let vault_a = ctx.accounts.vault_token_a.key();
    let vault_b = ctx.accounts.vault_token_b.key();
    require_keys_eq!(
        vault_a,
        get_associated_token_address(&vault_key, &ctx.accounts.vault_token_a.mint),
        SolBridgeError::VaultPositionMismatch
    );
    require_keys_eq!(
        vault_b,
        get_associated_token_address(&vault_key, &ctx.accounts.vault_token_b.mint),
        SolBridgeError::VaultPositionMismatch
    );
    let amount_a = ctx.accounts.liquidity_vault.protocol_fee_a.min(ctx.accounts.vault_token_a.amount);
    let amount_b = ctx.accounts.liquidity_vault.protocol_fee_b.min(ctx.accounts.vault_token_b.amount);
    let accounts = &ctx.accounts;
    for (amount, from, to) in [
        (amount_a, &accounts.vault_token_a, &accounts.treasury_token_a),
        (amount_b, &accounts.vault_token_b, &accounts.treasury_token_b),
    ] {
        if amount == 0 {
            continue;
        }
        signed(&accounts.liquidity_vault, |seeds| {
            token::transfer(
                CpiContext::new_with_signer(
                    accounts.token_program.to_account_info(),
                    Transfer {
                        from: from.to_account_info(),
                        to: to.to_account_info(),
                        authority: accounts.liquidity_vault.to_account_info(),
                    },
                    seeds,
                ),
                amount,
            )
        })?;
    }
    let vault = &mut ctx.accounts.liquidity_vault;
    vault.protocol_fee_a -= amount_a;
    vault.protocol_fee_b -= amount_b;
    emit!(ProtocolFeesClaimed { vault_id: vault.vault_id, amount_a, amount_b });
    Ok(())
}

#[event]
pub struct ProtocolFeesClaimed {
    pub vault_id: u8,
    pub amount_a: u64,
    pub amount_b: u64,
}
