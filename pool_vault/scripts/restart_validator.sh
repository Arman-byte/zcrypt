#!/usr/bin/env bash
# Restarts a plain local validator on 8899 from a clean slate.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT=8899
LEDGER="${TEST_VALIDATOR_LEDGER:-${TMPDIR:-/tmp}/sol_zcash_test_ledger}"
LOG="${TMPDIR:-/tmp}/sol_zcash_test_validator.log"

health() {
  curl -s -m 2 -X POST "http://127.0.0.1:$PORT" -H "Content-Type: application/json" \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2> /dev/null | grep -q ok
}

echo "Stopping the previous test validator..."
pkill -f "solana-test-validator.*$LEDGER" 2> /dev/null || true
pkill -9 -f "surfpool start" 2> /dev/null || true
pkill -9 -f "prover-darwin-arm64" 2> /dev/null || true
for _ in $(seq 1 15); do
  health || break
  sleep 1
done
if health; then
  echo "something else is serving Solana RPC on $PORT — stop it first (the playground: ./scripts/playground.sh down)" >&2
  exit 1
fi

echo "Starting a fresh solana-test-validator (log: $LOG)..."
nohup solana-test-validator --reset --quiet --ledger "$LEDGER" --rpc-port "$PORT" "$@" > "$LOG" 2>&1 &
VALIDATOR_PID=$!
disown
until health; do
  kill -0 "$VALIDATOR_PID" 2> /dev/null || {
    tail -30 "$LOG" >&2
    echo "the validator stopped during startup" >&2
    exit 1
  }
  sleep 1
done
echo "Ready."
