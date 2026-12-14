#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# A test build whose self-settle delay is seconds, kept apart from target/deploy so it is never deployed.
(cd programs/zcrypt && cargo build-sbf --tools-version v1.55 --features short-self-settle --sbf-out-dir ../../target/test-deploy)

./scripts/restart_validator.sh \
  --upgradeable-program 5rhtLUUHw9p8opYpvoy1nDXVUAf9QEynpSK6Jj73S6n4 target/test-deploy/zcrypt.so ~/.config/solana/id.json

export ANCHOR_PROVIDER_URL=http://127.0.0.1:8899
export ANCHOR_WALLET=~/.config/solana/id.json
npx ts-mocha -p ./tsconfig.json --paths -t 1000000 --exit tests/join_split.ts
