#!/usr/bin/env bash
# Tests scripts/setup_multisig.ts on a fresh local validator with throwaway keys and Squads v4 loaded
# from a mainnet dump (fetched once into target/squads).
set -euo pipefail
cd "$(dirname "$0")/.."

SQUADS=SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf
SQUADS_CONFIG=BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr
SQUADS_TREASURY=5DH2e3cJmFpyi6mk65EGFediunm4ui6BiKNUNrhWtD1b
DIR=target/squads
mkdir -p "$DIR"
if [ ! -f "$DIR/squads.so" ]; then
  echo "Fetching the Squads v4 program and its config from mainnet..."
  solana program dump -u m "$SQUADS" "$DIR/squads.so"
  solana account -u m "$SQUADS_CONFIG" --output json -o "$DIR/config.json" > /dev/null
  solana account -u m "$SQUADS_TREASURY" --output json -o "$DIR/treasury.json" > /dev/null
fi

export MULTISIG_TEST_DIR
MULTISIG_TEST_DIR=$(mktemp -d)
trap 'rm -rf "$MULTISIG_TEST_DIR"' EXIT
solana-keygen new --no-bip39-passphrase --silent --force -o "$MULTISIG_TEST_DIR/upgrade.json" > /dev/null

./scripts/restart_validator.sh \
  --upgradeable-program 5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4 target/deploy/zcrypt.so "$MULTISIG_TEST_DIR/upgrade.json" \
  --bpf-program "$SQUADS" "$DIR/squads.so" \
  --account "$SQUADS_CONFIG" "$DIR/config.json" \
  --account "$SQUADS_TREASURY" "$DIR/treasury.json"

export ANCHOR_PROVIDER_URL=http://127.0.0.1:8899
export ANCHOR_WALLET=~/.config/solana/id.json
npx ts-mocha -p ./tsconfig.json -t 1000000 tests/multisig.ts
