#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/restart_validator.sh \
  --upgradeable-program 5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4 target/deploy/sol_zcash_bridge.so ~/.config/solana/id.json

export ANCHOR_PROVIDER_URL=http://127.0.0.1:8899
export ANCHOR_WALLET=~/.config/solana/id.json
npx ts-mocha -p ./tsconfig.json --paths -t 1000000 --exit tests/join_split.ts
