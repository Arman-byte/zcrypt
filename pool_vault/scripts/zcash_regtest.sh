#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

Z3_REPO=https://github.com/ZcashFoundation/z3.git
Z3_COMMIT=e84ce9fd8e864ff0b2a8a62f6ce14392145db0fb # 2026-08-10: Zebra 6.2.3, Zallet 0.1.0-beta.1
ZEBRA_IMAGE="${Z3_ZEBRA_IMAGE:-zfnd/zebra:6.4.2@sha256:6faf86c426d6fbdb2c10c9abde9c78d60bb0ef6d8742f05fa05eee9e7975c11d}"
Z3_DIR="${ZCASH_REGTEST_DIR:-$PWD/.zcash_regtest/z3}"
USER_WALLET_COMPOSE="$PWD/scripts/zcash_regtest_user_wallet.yml"
PATCHED_COMPOSE="$PWD/scripts/zcash_regtest_patched.yml"
PATCHED_IMAGE="${Z3_ZALLET_IMAGE:-zallet-zaino-patched:beta.3-memo}"
PATCHED_CONFIG="$PWD/.zcash_regtest/zallet-patched.toml"
STOCK_ZALLET="${ZCASH_REGTEST_STOCK_ZALLET:-0}"
ZALLET_URL=http://127.0.0.1:50232
USER_ZALLET_URL=http://127.0.0.1:50233
ZEBRA_URL=http://127.0.0.1:29232
RPC_AUTH=zebra:zebra

die() {
  echo "$*" >&2
  exit 1
}

compose() {
  local overlays=(-f "$USER_WALLET_COMPOSE")
  if [ "$STOCK_ZALLET" != 1 ]; then
    overlays+=(-f "$PATCHED_COMPOSE")
  fi
  (cd "$Z3_DIR" && Z3_ZEBRA_IMAGE="$ZEBRA_IMAGE" Z3_ZALLET_IMAGE="$PATCHED_IMAGE" ZALLET_PATCHED_CONFIG="$PATCHED_CONFIG" \
    docker compose --env-file .env.regtest \
    -f docker-compose.yml -f docker-compose.regtest.yml "${overlays[@]}" "$@")
}

# The patched image and the config it needs.
require_patched_zallet() {
  [ "$STOCK_ZALLET" != 1 ] || return 0
  docker image inspect "$PATCHED_IMAGE" > /dev/null 2>&1 ||
    die "no patched Zallet image ($PATCHED_IMAGE). Build it: ./scripts/build_patched_zallet.sh (~16 min), or run with ZCASH_REGTEST_STOCK_ZALLET=1 to use Z3's beta.1."
}

ensure_patched_config() {
  [ "$STOCK_ZALLET" != 1 ] || return 0
  if [ ! -f "$PATCHED_CONFIG" ]; then
    echo "Writing $PATCHED_CONFIG (Z3's regtest zallet.toml + beta.3's RPC bind setting)..."
    [ -f "$Z3_DIR/config/regtest/zallet.toml" ] || (cd "$Z3_DIR" && ./scripts/regtest-init.sh --prepare-only)
    [ -f "$Z3_DIR/config/regtest/zallet.toml" ] || die "Z3's regtest-init.sh didn't write config/regtest/zallet.toml"
    awk '{ print } /^\[rpc\]$/ { print "# Zallet beta.3 refuses a non-loopback bind otherwise; inside Docker the"; print "# published port (127.0.0.1 only) is the sole way in."; print "allow_insecure_remote_bind = true" }' \
      "$Z3_DIR/config/regtest/zallet.toml" > "$PATCHED_CONFIG"
  fi
}

require_docker() {
  command -v docker > /dev/null || die "Docker isn't installed. Install Docker Desktop and open it once."
  docker info > /dev/null 2>&1 || die "Docker isn't running. Open Docker Desktop and wait until it says it's running."
}

rpc() {
  local url=$1 method=$2 params=${3:-[]}
  local response
  response=$(curl -s -m 60 -u "$RPC_AUTH" -X POST -H "Content-Type: application/json" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}" "$url") ||
    die "no answer from $url — is the stack up? (./scripts/zcash_regtest.sh up)"
  echo "$response"
  if echo "$response" | grep -q '"error":{'; then
    return 1
  fi
}

wait_for() {
  local name=$1 url=$2 method=$3
  echo "Waiting for $name..."
  for _ in $(seq 1 90); do
    if curl -s -m 5 -u "$RPC_AUTH" -X POST -H "Content-Type: application/json" \
      -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":[]}" "$url" 2> /dev/null | grep -q '"result"'; then
      echo "  $name is up"
      return 0
    fi
    sleep 2
  done
  compose logs --tail 40 >&2 || true
  die "$name did not come up"
}

wait_synced() {
  local name=$1 url=$2 tip status
  tip=$(block_count)
  [ -n "$tip" ] || die "no answer from Zebra"
  echo "Waiting for $name to catch up to height $tip..."
  local synced
  for _ in $(seq 1 120); do
    status=$(rpc "$url" getwalletstatus 2> /dev/null || true)
    synced=$(echo "$status" | sed -n 's/.*"fully_synced_height":\([0-9]*\).*/\1/p')
    [ -n "$synced" ] || synced=$(echo "$status" | sed -n 's/.*"wallet_tip":{[^}]*"height":\([0-9]*\).*/\1/p')
    if [ -n "$synced" ] && [ "$synced" -ge "$tip" ] 2> /dev/null &&
      [ "$(echo "$status" | sed -n 's/.*"node_tip":{[^}]*"height":\([0-9]*\).*/\1/p')" ] &&
      [ "$(echo "$status" | sed -n 's/.*"node_tip":{[^}]*"height":\([0-9]*\).*/\1/p')" -ge "$tip" ] 2> /dev/null; then
      echo "  $name is caught up"
      return 0
    fi
    sleep 2
  done
  die "$name did not catch up to height $tip: $status"
}

fetch_z3() {
  if [ ! -d "$Z3_DIR/.git" ]; then
    echo "Fetching Z3 into $Z3_DIR..."
    mkdir -p "$(dirname "$Z3_DIR")"
    git clone --quiet "$Z3_REPO" "$Z3_DIR"
  fi
  if [ "$(git -C "$Z3_DIR" rev-parse HEAD)" != "$Z3_COMMIT" ]; then
    git -C "$Z3_DIR" fetch --quiet origin
    git -C "$Z3_DIR" checkout --quiet "$Z3_COMMIT"
  fi
}

# wallet_initialized VOLUME: whether VOLUME already holds a wallet database.
wallet_initialized() {
  docker volume inspect "$1" > /dev/null 2>&1 &&
    [ "$(docker run --rm -v "$1":/data busybox sh -c 'test -s /data/wallet.db && echo 1 || echo 0')" = 1 ]
}

block_count() {
  rpc "$ZEBRA_URL" getblockcount 2> /dev/null | sed -n 's/.*"result":\([0-9]*\).*/\1/p' || true
}

# Mines until the chain is `target` blocks high.
mine_to() {
  local target=$1 height
  for _ in $(seq 1 30); do
    height=$(block_count)
    [ -n "$height" ] && [ "$height" -ge "$target" ] && return 0
    rpc "$ZEBRA_URL" generate "[$((target - ${height:-0}))]" > /dev/null 2>&1 || sleep 2
  done
  die "Zebra would not mine to height $target"
}

# zallet_command SERVICE SUBCOMMAND [COMPOSE_RUN_FLAGS...]
zallet_command() {
  local service=$1 subcommand=$2
  shift 2
  compose run --rm "$@" "$service" --datadir /var/lib/zallet --config /etc/zallet/zallet.toml "$subcommand"
}

create_wallet() {
  local service=$1 volume=$2
  docker run --rm -v "$volume":/data busybox sh -c 'test ! -e /data/wallet.db' ||
    die "$volume already has a wallet database; refusing to replace it (use reset to start over)"
  docker run --rm -v "$volume":/data busybox \
    sh -c 'touch /data/.z3-volume-initialized && chown 1000:1000 /data /data/.z3-volume-initialized && rm -f /data/.lock'
  if [ "$(docker run --rm -v "$volume":/data busybox sh -c 'test -f /data/identity.txt && echo 1 || echo 0')" = 0 ]; then
    zallet_command "$service" generate-encryption-identity --no-deps
  fi
  zallet_command "$service" init-wallet-encryption
  zallet_command "$service" generate-mnemonic
}

init_regtest() {
  (cd "$Z3_DIR" && ./scripts/regtest-init.sh --prepare-only)
  ensure_patched_config
  compose --profile "*" down --remove-orphans > /dev/null 2>&1 || true
  compose up -d zebra
  wait_for Zebra "$ZEBRA_URL" getblockchaininfo
  echo "Mining to height 2 (NU5 through NU6.3 activate there)..."
  mine_to 2
  create_wallet zallet z3-regtest-zallet
}

# The user's wallet gets one account, "user".
ensure_user_account() {
  if rpc "$USER_ZALLET_URL" z_listaccounts | grep -q '"name":"user"'; then
    return 0
  fi
  echo "Creating the user's account..."
  local response
  # Zallet can refuse for a moment after it starts answering RPC.
  for _ in $(seq 1 15); do
    if response=$(rpc "$USER_ZALLET_URL" z_getnewaccount '["user"]'); then
      mine_to $(($(block_count) + 1))
      return 0
    fi
    sleep 2
  done
  die "the user's Zallet wouldn't create an account: $response"
}

case "${1:-}" in
  up)
    require_docker
    require_patched_zallet
    fetch_z3
    ensure_patched_config
    if ! wallet_initialized z3-regtest-zallet; then
      echo "First run: creating the regtest chain and wallet..."
      init_regtest
    fi
    if ! wallet_initialized z3-regtest-zallet-user; then
      echo "Creating the user's wallet..."
      create_wallet zallet-user z3-regtest-zallet-user
    fi
    compose up -d zebra zallet zallet-user
    wait_for Zebra "$ZEBRA_URL" getblockchaininfo
    wait_for Zallet "$ZALLET_URL" z_listaccounts
    wait_for "the user's Zallet" "$USER_ZALLET_URL" z_listaccounts
    wait_synced Zallet "$ZALLET_URL"
    wait_synced "the user's Zallet" "$USER_ZALLET_URL"
    ensure_user_account
    ;;
  down)
    require_docker
    [ -d "$Z3_DIR" ] || die "nothing to stop: $Z3_DIR doesn't exist"
    compose --profile "*" down
    ;;
  reset)
    require_docker
    [ -d "$Z3_DIR" ] || die "nothing to reset: $Z3_DIR doesn't exist"
    read -r -p "Delete the regtest chain and both wallets? [y/N] " answer
    [ "$answer" = "y" ] || die "left as it was"
    compose --profile "*" down -v
    ;;
  mine)
    height=$(block_count)
    [ -n "$height" ] || die "no answer from Zebra — is the stack up? (./scripts/zcash_regtest.sh up)"
    mine_to $((height + ${2:-1}))
    block_count
    ;;
  wallet)
    [ -n "${2:-}" ] || die "usage: $0 wallet METHOD [PARAMS_JSON]"
    rpc "$ZALLET_URL" "$2" "${3:-[]}"
    ;;
  user-wallet)
    [ -n "${2:-}" ] || die "usage: $0 user-wallet METHOD [PARAMS_JSON]"
    rpc "$USER_ZALLET_URL" "$2" "${3:-[]}"
    ;;
  node)
    [ -n "${2:-}" ] || die "usage: $0 node METHOD [PARAMS_JSON]"
    rpc "$ZEBRA_URL" "$2" "${3:-[]}"
    ;;
  *)
    sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
