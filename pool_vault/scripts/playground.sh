#!/usr/bin/env bash
# A hands-on playground for the bridge: you are a Zcash user, one command per step.
set -euo pipefail
cd "$(dirname "$0")/.."

DIR=.playground
TS_NODE=(node ./node_modules/.bin/ts-node -T -P tsconfig.json)

die() {
  echo "$*" >&2
  exit 1
}

# answers PORT|URL METHOD [USER:PASSWORD]
answers() {
  local target=$1
  [[ $target == http* ]] || target="http://127.0.0.1:$target"
  curl -s -m 5 -u "${3:-zebra:zebra}" -X POST -H "Content-Type: application/json" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":[]}" "$target" 2> /dev/null | grep -q '"result"'
}

stop_pid() {
  local file=$DIR/$1.pid
  [ -f "$file" ] || return 0
  local pid
  pid=$(cat "$file")
  if kill -0 "$pid" 2> /dev/null; then
    kill "$pid" 2> /dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2> /dev/null || break; sleep 0.5; done
    kill -9 "$pid" 2> /dev/null || true
  fi
  rm -f "$file"
}

case "${1:-help}" in
  up)
    NETWORK=regtest
    BRIDGE=on
    PROCESSES=in-process
    for arg in "${@:2}"; do
      case "$arg" in
        --testnet) NETWORK=testnet ;;
        --no-zcash) NETWORK=off ;;
        --near-testnet) NETWORK=testnet BRIDGE=off ;;
        --prod) PROCESSES=prod ;;
        *) die "usage: ./scripts/playground.sh up [--testnet|--no-zcash|--near-testnet] [--prod]" ;;
      esac
    done
    if [ "$NETWORK" = off ]; then
      :
    elif [ "$NETWORK" = testnet ]; then
      answers "${ZCASH_TESTNET_ZALLET_URL:-40232}" getwalletstatus "zebra:${ZCASH_TESTNET_RPC_PASSWORD:-zebra}" ||
        die "the Zcash testnet wallet isn't answering — once Zebra has synced (./scripts/zcash_testnet.sh status), start it with ./scripts/zcash_testnet.sh up"
    else
      answers 29232 getblockcount && answers 50232 getwalletstatus && answers 50233 getwalletstatus ||
        die "the Zcash regtest stack isn't answering — start it with ./scripts/zcash_regtest.sh up"
    fi
    stop_pid serve
    stop_pid validator
    rm -rf "$DIR"
    mkdir -p "$DIR"

    if answers 8899 getHealth; then
      die "something is already serving Solana RPC on 8899 — stop it first: pkill -f solana-test-validator"
    fi

    echo "Starting the Solana validator with mainnet's markets cloned (a minute or two)..."
    MARKET_FORK_PORT=8899 MARKET_FORK_FRESH_ZEC_PRICE=1 nohup ./scripts/start_market_fork.sh > "$DIR/validator.log" 2>&1 &
    echo $! > "$DIR/validator.pid"
    until curl -s -m 2 -X POST http://127.0.0.1:8899 -H "Content-Type: application/json" \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2> /dev/null | grep -q ok; do
      kill -0 "$(cat "$DIR/validator.pid")" 2> /dev/null || { tail -30 "$DIR/validator.log"; die "the validator stopped during startup"; }
      sleep 2
    done

    echo "Setting up the pool, the federation's stocks, the relayer and the indexer (a few minutes)..."
    # At a lower priority than the validator.
    PLAYGROUND_ZCASH=$NETWORK PLAYGROUND_BRIDGE=$BRIDGE PLAYGROUND_PROCESSES=$PROCESSES ANCHOR_WALLET="${ANCHOR_WALLET:-$HOME/.config/solana/id.json}" \
      nohup nice -n 10 "${TS_NODE[@]}" scripts/playground_serve.ts > "$DIR/federation.log" 2>&1 &
    echo $! > "$DIR/serve.pid"
    until [ -f "$DIR/stack.json" ]; do
      kill -0 "$(cat "$DIR/serve.pid")" 2> /dev/null || { tail -30 "$DIR/federation.log"; die "the federation side stopped during setup"; }
      sleep 2
    done
    echo
    if [ "$NETWORK" = off ]; then
      echo "Ready, without Zcash: the way in is NEAR Intents, played by a local fake 1Click."
      echo "  1. cd app && npm run dev, then open http://localhost:5173"
      echo "  2. Shielded balance → ZEC → \"From Zcash, through NEAR Intents\" → \"Send it (playground)\""
      echo "  ./scripts/playground.sh logs      (what the federation is doing)"
    elif [ "$BRIDGE" = off ]; then
      grep "1Click (stand-in)" "$DIR/federation.log" | sed 's/^[0-9:]* //'
      echo
      echo "Ready: the testnet demo. NEAR Intents is played by the stand-in, with real testnet ZEC."
      echo "  1. cd app && npm run dev, then open http://localhost:5173"
      echo "  2. Shielded balance → ZEC → \"From Zcash, through NEAR Intents\": pay the address it shows"
      echo "     from a testnet wallet, or \"Send it (playground)\" to pay from the playground's user Zallet"
      echo "  ./scripts/playground.sh logs      (what the federation is doing)"
    elif [ "$NETWORK" = testnet ]; then
      grep "Zcash (testnet)" "$DIR/federation.log" | sed 's/^[0-9:]* //'
      echo
      echo "Ready, on Zcash testnet. You're the user:"
      echo "  1. cd app && npm run dev, then open http://localhost:5173"
      echo "  2. Phantom on its Localhost network: connect it in the app"
      echo "  3. pay the deposit the app shows from your Zcash wallet app (get TAZ from a testnet faucet first)"
      echo "  ./scripts/playground.sh logs      (what the federation is doing)"
    else
      echo "Ready. You're a Zcash user with ZEC in your own wallet. Start with:"
      echo "  ./scripts/playground.sh price"
      echo "  ./scripts/playground.sh help      (every step)"
    fi
    ;;
  down)
    stop_pid serve
    stop_pid validator
    echo "stopped"
    ;;
  logs)
    [ -f "$DIR/federation.log" ] || die "nothing to show — start with ./scripts/playground.sh up"
    tail -n 40 -f "$DIR/federation.log"
    ;;
  *)
    exec "${TS_NODE[@]}" scripts/playground.ts "$@"
    ;;
esac
