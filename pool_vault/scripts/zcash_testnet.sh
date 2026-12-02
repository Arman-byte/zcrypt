#!/usr/bin/env bash
# The federation's Zcash side on the public TESTNET, so a real wallet can pay it.
set -euo pipefail
cd "$(dirname "$0")/.."

Z3_DIR="${ZCASH_REGTEST_DIR:-$PWD/.zcash_regtest/z3}"
PATCHED_COMPOSE="$PWD/scripts/zcash_testnet_patched.yml"
BACKEND_COMPOSE="$PWD/scripts/zcash_testnet_zebra_backend.yml"
PATCHED_IMAGE="${Z3_ZALLET_IMAGE:-zallet-zebra-patched:nu7-3ee8207}"
ZEBRA_IMAGE="${Z3_ZEBRA_IMAGE:-zebra-indexer:7.0.0-reorg100}"
TESTNET_CONFIG="$PWD/.zcash_regtest/zallet-testnet.toml"
ZEBRA_BACKEND_CONFIG="$PWD/.zcash_regtest/zallet-testnet-zebra.toml"
BACKUP_DIR="$PWD/.zcash_regtest/backups"
USER_WALLET_COMPOSE="$PWD/scripts/zcash_testnet_user_wallet.yml"
ZEBRA_URL=http://127.0.0.1:18232
RPC_PASSWORD="${ZCASH_TESTNET_RPC_PASSWORD:-zebra}"
RPC_AUTH="zebra:$RPC_PASSWORD"
# Which wallet the wallet commands act on.
case "${ZCASH_TESTNET_WALLET:-federation}" in
  federation)
    ZALLET_SERVICE=zallet
    ZALLET_VOLUME=z3-testnet-zallet
    ZALLET_URL=http://127.0.0.1:40232
    ACCOUNT_NAME=federation
    ;;
  user)
    ZALLET_SERVICE=zallet-user
    ZALLET_VOLUME=z3-testnet-zallet-user
    ZALLET_URL=http://127.0.0.1:40242
    ACCOUNT_NAME=user
    ;;
  *)
    echo "ZCASH_TESTNET_WALLET must be federation or user" >&2
    exit 1
    ;;
esac

die() {
  echo "$*" >&2
  exit 1
}

compose() {
  (cd "$Z3_DIR" && Z3_ZEBRA_IMAGE="$ZEBRA_IMAGE" Z3_ZALLET_IMAGE="$PATCHED_IMAGE" ZALLET_TESTNET_CONFIG="$ZEBRA_BACKEND_CONFIG" \
    docker compose --env-file .env.testnet -f docker-compose.yml -f "$PATCHED_COMPOSE" -f "$BACKEND_COMPOSE" -f "$USER_WALLET_COMPOSE" "$@")
}

require_docker() {
  command -v docker > /dev/null || die "Docker isn't installed. Install Docker Desktop and open it once."
  docker info > /dev/null 2>&1 || die "Docker isn't running. Open Docker Desktop and wait until it says it's running."
  docker image inspect "$PATCHED_IMAGE" > /dev/null 2>&1 ||
    die "no patched Zallet image ($PATCHED_IMAGE). Build it: ./scripts/build_patched_zallet.sh nu7"
  docker image inspect "$ZEBRA_IMAGE" > /dev/null 2>&1 ||
    die "no Zebra image with the indexer feature ($ZEBRA_IMAGE). Build it: ./scripts/build_zebra_indexer.sh"
  [ -d "$Z3_DIR/.git" ] || die "Z3 isn't checked out yet — run ./scripts/zcash_regtest.sh up once to fetch it."
}

rpc() {
  local url=$1 method=$2 params=${3:-[]} auth=$4
  local response
  response=$(curl -s -m 60 -u "$auth" -X POST -H "Content-Type: application/json" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}" "$url") ||
    die "no answer from $url — is it up? (./scripts/zcash_testnet.sh up)"
  echo "$response"
  if echo "$response" | grep -q '"error":{'; then
    return 1
  fi
}

zebra_cookie() {
  docker run --rm -v z3-testnet-cookie:/auth busybox cat /auth/.cookie 2> /dev/null || true
}

# Zebra's cookie file already holds "user:password", which is exactly what curl wants for basic auth.
node_rpc() {
  local cookie
  cookie=$(zebra_cookie)
  [ -n "$cookie" ] || die "Zebra hasn't written its RPC cookie yet — give it a moment after starting."
  rpc "$ZEBRA_URL" "$1" "${2:-[]}" "$cookie"
}

wallet_rpc() {
  rpc "$ZALLET_URL" "$1" "${2:-[]}" "$RPC_AUTH"
}

ensure_config() {
  [ -f "$TESTNET_CONFIG" ] && return 0
  command -v openssl > /dev/null || die "openssl is needed once, to hash the wallet's RPC password."
  local example="$Z3_DIR/config/testnet/zallet.toml.example" salt hash
  [ -f "$example" ] || die "missing $example"
  salt="$(openssl rand -hex 16)"
  hash="$(printf '%s' "$RPC_PASSWORD" | openssl dgst -sha256 -mac HMAC -macopt "key:$salt" | awk '{print $NF}')"
  {
    cat "$example"
    echo "# Zallet beta.3 refuses a non-loopback bind otherwise; inside Docker the"
    echo "# published port (127.0.0.1 only) is the sole way in."
    echo "allow_insecure_remote_bind = true"
    echo
    echo "[[rpc.auth]]"
    echo "user = \"zebra\""
    echo "pwhash = \"${salt}\$${hash}\""
  } > "$TESTNET_CONFIG"
  echo "Wrote $TESTNET_CONFIG"
}

ensure_zebra_backend_config() {
  ensure_config
  [ -f "$ZEBRA_BACKEND_CONFIG" ] && return 0
  {
    echo "# Zallet's zebra backend (scripts/zcash_testnet_zebra_backend.yml)."
    echo "backend = \"zebra\""
    echo
    cat "$TESTNET_CONFIG"
    echo
    echo "[indexer.read_state_service]"
    echo "# Zebra's gRPC indexer (ZEBRA_RPC__INDEXER_LISTEN_ADDR), on the compose network."
    echo "grpc_address = \"zebra:8230\""
    echo "# Zebra's state volume, mounted read-only."
    echo "zebra_state_path = \"/var/lib/zebra-state\""
  } > "$ZEBRA_BACKEND_CONFIG"
  echo "Wrote $ZEBRA_BACKEND_CONFIG"
}

backup_wallet_once() {
  [ "$ZALLET_SERVICE" = zallet ] || return 0
  local marker="$BACKUP_DIR/testnet-zallet-before-zebra-backend.tar"
  [ -f "$marker" ] && return 0
  wallet_initialized || return 0
  mkdir -p "$BACKUP_DIR"
  compose stop "$ZALLET_SERVICE" > /dev/null 2>&1 || true
  docker run --rm -v "$ZALLET_VOLUME":/data:ro -v "$BACKUP_DIR":/backup busybox \
    tar -cf /backup/testnet-zallet-before-zebra-backend.tar -C /data .
  echo "Backed up the testnet wallet to $marker"
}

zallet_run() {
  compose run --rm --no-deps "$ZALLET_SERVICE" --datadir /var/lib/zallet --config /etc/zallet/zallet.toml "$@"
}

wallet_initialized() {
  docker volume inspect "$ZALLET_VOLUME" > /dev/null 2>&1 &&
    [ "$(docker run --rm -v "$ZALLET_VOLUME":/data busybox sh -c 'test -s /data/wallet.db && echo 1 || echo 0')" = 1 ]
}

create_wallet() {
  docker run --rm -v "$ZALLET_VOLUME":/data busybox sh -c 'test ! -e /data/wallet.db' ||
    die "the testnet wallet already exists; refusing to replace it"
  docker run --rm -v "$ZALLET_VOLUME":/data busybox \
    sh -c 'touch /data/.z3-volume-initialized && chown 1000:1000 /data /data/.z3-volume-initialized && rm -f /data/.lock'
  local run="compose run --rm --no-deps $ZALLET_SERVICE --datadir /var/lib/zallet --config /etc/zallet/zallet.toml"
  if [ "$(docker run --rm -v "$ZALLET_VOLUME":/data busybox sh -c 'test -f /data/identity.txt && echo 1 || echo 0')" = 0 ]; then
    $run generate-encryption-identity
  fi
  $run init-wallet-encryption
  $run generate-mnemonic
  echo "Created the $ACCOUNT_NAME testnet wallet. Its seed lives in the $ZALLET_VOLUME volume."
  echo "Zallet will refuse to create the $ACCOUNT_NAME account until the phrase is confirmed:"
  local prefix=""
  [ "$ACCOUNT_NAME" = federation ] || prefix="ZCASH_TESTNET_WALLET=$ACCOUNT_NAME "
  echo "  ${prefix}./scripts/zcash_testnet.sh show-phrase     write it down"
  echo "  ${prefix}./scripts/zcash_testnet.sh confirm-backup  type the words it asks for"
}

# How far Zebra has verified, as height and as a fraction of the chain's work.
sync_progress() {
  node_rpc getblockchaininfo 2> /dev/null || return 1
}

case "${1:-}" in
  sync)
    require_docker
    ensure_zebra_backend_config
    compose up -d zebra
    echo "Zebra is syncing testnet. The first pass is a few hours; it resumes where it left off."
    echo "Watch it with: ./scripts/zcash_testnet.sh status"
    ;;
  up)
    require_docker
    ensure_zebra_backend_config
    compose up -d zebra
    if ! wallet_initialized; then
      echo "Creating the $ACCOUNT_NAME testnet wallet..."
      create_wallet
    fi
    backup_wallet_once
    compose up -d "$ZALLET_SERVICE"
    echo "Zebra and the wallet are up. Zallet scans only from its birthday height, so it is"
    echo "ready shortly after Zebra is. Check with: ./scripts/zcash_testnet.sh status"
    ;;
  status)
    require_docker
    if info=$(sync_progress); then
      height=$(echo "$info" | sed -n 's/.*"blocks":\([0-9]*\).*/\1/p')
      progress=$(echo "$info" | sed -n 's/.*"verificationprogress":\([0-9.e-]*\).*/\1/p')
      printf "Zebra: height %s, %s%% verified\n" "$height" "$(awk -v p="${progress:-0}" 'BEGIN { printf "%.2f", p * 100 }')"
    else
      echo "Zebra: not answering yet"
    fi
    if wallet=$(wallet_rpc getwalletstatus 2> /dev/null); then
      scanned=$(echo "$wallet" | sed -n 's/.*"fully_synced_height":\([0-9]*\).*/\1/p')
      [ -n "$scanned" ] || scanned=$(echo "$wallet" | sed -n 's/.*"wallet_tip":{[^}]*"height":\([0-9]*\).*/\1/p')
      echo "Zallet: scanned to ${scanned:-?}"
    else
      echo "Zallet: not running (start it with ./scripts/zcash_testnet.sh up once Zebra is caught up)"
    fi
    ;;
  address)
    require_docker
    accounts=$(wallet_rpc z_listaccounts)
    uuid=$(echo "$accounts" | sed -n "s/.*{\"account_uuid\":\"\([^\"]*\)\",\"name\":\"$ACCOUNT_NAME\".*/\1/p")
    if [ -z "$uuid" ]; then
      echo "Creating the $ACCOUNT_NAME account..."
      uuid=$(wallet_rpc z_getnewaccount "[\"$ACCOUNT_NAME\"]" | sed -n 's/.*"account_uuid":"\([^"]*\)".*/\1/p')
    fi
    echo "account $uuid"
    wallet_rpc z_getaddressforaccount "[\"$uuid\",[\"orchard\"],1]" | sed -n 's/.*"address":"\([^"]*\)".*/\1/p'
    ;;
  show-phrase)
    # The wallet's BIP 39 recovery phrase, so it can be written down before `confirm-backup`.
    require_docker
    echo "This prints the testnet wallet's recovery phrase. It is a throwaway wallet holding"
    echo "worthless coins, but the phrase is still a key: don't paste it anywhere shared."
    echo
    compose stop "$ZALLET_SERVICE" > /dev/null 2>&1 || true
    compose run --rm --no-deps -T "$ZALLET_SERVICE" --datadir /var/lib/zallet --config /etc/zallet/zallet.toml \
      export-mnemonic --armor 2> /dev/null < /dev/null |
      docker run --rm -i -v "$ZALLET_VOLUME":/data:ro alpine:3.20 \
        sh -c 'apk add -q --no-progress age > /dev/null && age -d -i /data/identity.txt' || true
    echo
    compose up -d "$ZALLET_SERVICE"
    ;;
  confirm-backup)
    require_docker
    compose stop "$ZALLET_SERVICE" > /dev/null 2>&1 || true
    zallet_run confirm-backup || true
    compose up -d "$ZALLET_SERVICE"
    echo
    echo "If that succeeded: ./scripts/zcash_testnet.sh address"
    ;;
  down)
    require_docker
    compose down
    ;;
  restart-node)
    require_docker
    compose restart zebra
    ;;
  wallet)
    [ -n "${2:-}" ] || die "usage: $0 wallet METHOD [PARAMS_JSON]"
    wallet_rpc "$2" "${3:-[]}"
    ;;
  node)
    [ -n "${2:-}" ] || die "usage: $0 node METHOD [PARAMS_JSON]"
    node_rpc "$2" "${3:-[]}"
    ;;
  *)
    sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
