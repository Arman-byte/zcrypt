# zcrypt

Private value transfer between Zcash's shielded pool and Solana. Shielded ZEC
is private but earns nothing; Solana markets earn yield but are public. zcrypt
moves value between the two without linking the Solana side to the Zcash side,
and lets users provide liquidity on Solana without the position being tied to
them.

Three flows share one shielded pool per asset (ZEC, SOL, USDC): **Zcash →
Solana**, **Solana → Zcash**, and **Solana only**. Values and asset types are
hidden inside the pool (Groth16 join-splits); each payout goes to a one-time
stealth wallet; operations go out through a relayer at a constant rate with
decoys.

**Status:** testnet only, not audited, no real funds.

The Zcash leg currently goes through NEAR Intents (1Click). NEAR has no testnet, so the testnet demo uses a stand-in
for 1Click that moves real testnet ZEC through its own wallet.

## Layout

Everything lives in `pool_vault/`:

| Path | What |
|---|---|
| `programs/sol_zcash_bridge` | Shielded pool program: pool assets, notes, join-splits, settlement, liquidity vaults |
| `circuits/` | Join-split circuit (circom) and its built keys |
| `federation/` | Federation service, relayer, leaf indexer, OHTTP gateway, NEAR Intents route |
| `scripts/` | Client libraries (notes, proofs, stealth keys, recovery) and the playground |
| `app/` | Web app (Vite + React) |
| `tests/` | Logic, app and validator-backed suites |

## Requirements

| Tool | Version | Needed for |
|---|---|---|
| Node.js + npm | 24.x | everything |
| Rust | 1.89 (pinned by `rust-toolchain.toml`) | building the programs |
| Solana CLI (Agave) | 3.0.10 | validator, deploys |
| Anchor | 0.32.1 | IDLs |
| Docker | running | Zcash testnet / regtest (Zebra + Zallet) |
| circom 2 | optional | only to rebuild circuits (built ones are committed) |

## Quick start

```sh
cd pool_vault
npm install && (cd app && npm install)
solana-keygen new --no-bip39-passphrase   # skip if ~/.config/solana/id.json exists
./build.sh                                # programs + IDLs (not plain `anchor build`)
npm run typecheck
npm run test:logic                        # no validator, under a minute
npm run test:app
```

Run the stack (mainnet-fork validator + federation side) and the web app:

```sh
./scripts/playground.sh up --no-zcash       # no Docker: way in via the fake 1Click
./scripts/playground.sh up --near-testnet   # testnet demo: needs ./scripts/zcash_testnet.sh up first
./scripts/playground.sh up                  # local Zcash regtest: needs ./scripts/zcash_regtest.sh up first
cd app && npm run dev                       # http://localhost:5173
```

`./scripts/playground.sh down` stops it; stop it before running the
`scripts/run_*.sh` validator suites, which use the same port.

## License

MIT for the code in this repo (see `LICENSE`). The circuits and the web app
use GPL-3.0 libraries (circomlib, circomlibjs, snarkjs), so the compiled
circuit artifacts and app bundle include GPL-3.0 code; see `NOTICE`.
