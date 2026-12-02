#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

LOG="${TMPDIR:-/tmp}/sol_zcash_market_fork.log"
./scripts/start_market_fork.sh > "$LOG" 2>&1 &
VALIDATOR_PID=$!
trap 'kill $VALIDATOR_PID 2>/dev/null || true' EXIT

echo "Cloning mainnet accounts and starting the validator (log: $LOG)..."
until curl -s -m 2 -X POST http://127.0.0.1:8999 -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null | grep -q ok; do
  if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
    echo "validator exited during startup:"
    tail -30 "$LOG"
    exit 1
  fi
  sleep 2
done
echo "  validator up"

export ANCHOR_PROVIDER_URL=http://127.0.0.1:8999
export ANCHOR_WALLET=~/.config/solana/id.json
# Test files to run can be given as arguments.
if [ "$#" -gt 0 ]; then
  TESTS=("$@")
else
  TESTS=(tests/federation_swap_fork.ts)
fi
npx ts-mocha -p ./tsconfig.json -t 1000000 --exit "${TESTS[@]}"
