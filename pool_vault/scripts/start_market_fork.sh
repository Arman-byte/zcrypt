#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

LEDGER="${MARKET_FORK_LEDGER:-${TMPDIR:-/tmp}/sol_zcash_market_fork_ledger}"
PORT="${MARKET_FORK_PORT:-8999}"
# Kept next to the RPC port so two validators don't fight over the faucet.
FAUCET_PORT="${MARKET_FORK_FAUCET_PORT:-$((PORT + 902))}"
ORCA_WHIRLPOOL_PROGRAM=whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc
METEORA_DLMM_PROGRAM=LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo
RAYDIUM_AMM_V4_PROGRAM=675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8

pick_source_rpc() {
  if [ -n "${MARKET_FORK_SOURCE_RPC:-}" ]; then
    echo "$MARKET_FORK_SOURCE_RPC"
    return
  fi
  local url
  for url in https://api.mainnet-beta.solana.com https://solana-rpc.publicnode.com; do
    if curl -s -m 8 -X POST -H "Content-Type: application/json" \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$url" 2> /dev/null | grep -q '"ok"'; then
      echo "$url"
      return
    fi
  done
  echo "no mainnet RPC answered (api.mainnet-beta.solana.com, solana-rpc.publicnode.com) — set MARKET_FORK_SOURCE_RPC to one that does" >&2
  return 1
}
SOURCE_RPC=$(pick_source_rpc)
export MARKET_FORK_SOURCE_RPC="$SOURCE_RPC"

echo "Deriving market accounts from $SOURCE_RPC..." >&2
MARKET_ACCOUNTS=$(npx ts-node -P tsconfig.json scripts/market_fork_accounts.ts)
if [ -z "$MARKET_ACCOUNTS" ]; then
  echo "no market accounts derived" >&2
  exit 1
fi

ACCOUNTS=(
  # Raydium SOL/USDC AMM v4: pool, vaults, LP mint, open/target orders, OpenBook market accounts
  58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2
  DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz
  HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz
  8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu
  HmiHHzq4Fym9e1D4qzLS6LDDM3tNsCTBPDWHTLZ763jY
  CZza3Ej4Mc58MnxWA385itCC9jCo3L1D7zc3LKy1bZMR
  8BnEgHoWFysVcuFFX7QztDmzuH8r5ZFvyP3sYwn1XTh6
  CKxTHwM9fPMRRvZmFnFoqKNd9pQR21c5Aq9bh5h9oghX
  6A5NHCj1yF6urc9wZNe6Bcjj4LVszQNj5DwAWG97yzMu
  5jWUncPNBMZJ3sTHKmMLszypVkoRK6bfEQMQUHweeQnh
  EaXdHx7x3mdGA38j5RSmKYSXMzAFzzUXCLNBEDXDn1d5
  8CvwxZ9Db6XbLD46NZwwmVDZZRDy7eydFcAGkXKh9axa
  HzdKMXqocYWqy7mh8AKDoZFJinjeGMfBKmGAxGbasc28
  7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE
  Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX
)

CLONE_ARGS=()
# MARKET_FORK_FRESH_ZEC_PRICE=1: load the Pyth ZEC account fresh and at Orca's price, not cloned as is.
FRESH_ZEC=""
if [ "${MARKET_FORK_FRESH_ZEC_PRICE:-0}" = 1 ]; then
  ZEC_PRICE_FILE="${TMPDIR:-/tmp}/sol_zcash_fork_zec_price.json"
  FRESH_ZEC=$(npx ts-node -T -P tsconfig.json scripts/fresh_zec_price.ts "$ZEC_PRICE_FILE")
  CLONE_ARGS+=(--account "$FRESH_ZEC" "$ZEC_PRICE_FILE")
fi
# $MARKET_ACCOUNTS is unquoted on purpose: one address per line.
for account in "${ACCOUNTS[@]}" $MARKET_ACCOUNTS; do
  [ "$account" = "$FRESH_ZEC" ] && continue
  CLONE_ARGS+=(--maybe-clone "$account")
done

exec solana-test-validator \
  --reset --quiet --ledger "$LEDGER" \
  --limit-ledger-size 500000000 \
  --rpc-port "$PORT" --faucet-port "$FAUCET_PORT" --dynamic-port-range 11000-11100 \
  --url "$SOURCE_RPC" \
  --clone-upgradeable-program "$ORCA_WHIRLPOOL_PROGRAM" \
  --clone-upgradeable-program "$METEORA_DLMM_PROGRAM" \
  --clone-upgradeable-program "$RAYDIUM_AMM_V4_PROGRAM" \
  "${CLONE_ARGS[@]}" \
  --upgradeable-program 5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4 target/deploy/sol_zcash_bridge.so \
    "${ANCHOR_WALLET:-$HOME/.config/solana/id.json}"
