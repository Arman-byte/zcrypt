#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

DIR=.demo-public
PORT=${DEMO_HOST_PORT:-18810}
# Testnet blocks come every 25 s past NU7: twenty minutes without one is Zebra.
STALL_MINUTES=${DEMO_ZEBRA_STALL_MINUTES:-20}
TS_NODE=(node ./node_modules/.bin/ts-node -T -P tsconfig.json)

die() {
  echo "$*" >&2
  exit 1
}

alive() {
  [ -f "$DIR/$1.pid" ] && kill -0 "$(cat "$DIR/$1.pid")" 2> /dev/null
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

playground_alive() {
  [ -f .playground/serve.pid ] && kill -0 "$(cat .playground/serve.pid)" 2> /dev/null && [ -f .playground/stack.json ]
}

# stack_field NAME: a field of the running playground's stack.json, "" if unset.
stack_field() {
  node -e 'const v = require("./.playground/stack.json")[process.argv[1]]; process.stdout.write(v == null ? "" : String(v))' "$1"
}

zebra_height() {
  ./scripts/zcash_testnet.sh node getblockcount 2> /dev/null | sed -n 's/.*"result":\([0-9]*\).*/\1/p'
}

start_host() {
  DEMO_HOST_PORT=$PORT nohup "${TS_NODE[@]}" scripts/demo_host.ts >> "$DIR/host.log" 2>&1 &
  echo $! > "$DIR/host.pid"
  for _ in $(seq 1 60); do
    curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/" && return 0
    alive host || break
    sleep 1
  done
  tail -20 "$DIR/host.log"
  return 1
}

case "${1:-help}" in
  up)
    command -v cloudflared > /dev/null || die "cloudflared isn't installed: brew install cloudflared"
    alive tunnel && die "already up at $(cat "$DIR/url" 2> /dev/null) — ./scripts/demo_public.sh down first"
    mkdir -p "$DIR"
    # --no-zcash: no Zcash testnet node; the fake 1Click simulates the ZEC side.
    MODE=testnet
    case "${2:-}" in
      "") ;;
      --no-zcash) MODE=off ;;
      *) die "usage: ./scripts/demo_public.sh up [--no-zcash]" ;;
    esac
    echo "$MODE" > "$DIR/mode"

    if playground_alive; then
      if [ "$MODE" = off ]; then
        [ "$(stack_field zcashNetwork)" = off ] ||
          die "the playground is running, but not in --no-zcash mode — ./scripts/playground.sh down, then run this again"
      else
        [ "$(stack_field zcashNetwork)" = testnet ] && [ "$(stack_field zcashBridge)" = false ] ||
          die "the playground is running, but not as the testnet demo — ./scripts/playground.sh down, then run this again"
      fi
      echo "Using the demo playground that's already running."
    elif [ "$MODE" = off ]; then
      ./scripts/playground.sh up --no-zcash
    else
      ./scripts/playground.sh up --near-testnet
    fi
    if [ "$MODE" = off ]; then label="Solana demo chain · Zcash side simulated"; else label="Zcash testnet · Solana demo chain"; fi

    keys=$(stack_field ohttpKeysHex)
    manager=$(stack_field oneClickManagerPubkey)
    [ -n "$keys" ] && [ -n "$manager" ] || die "the playground's stack.json has no OHTTP gateway key or stand-in key"

    echo "Building the app for the public link..."
    (cd app && env -u VITE_ALL_WALLETS -u VITE_PLAYGROUND_URL -u VITE_DEMO_URL \
      VITE_PLAYGROUND=0 VITE_DEMO=1 VITE_DEMO_ZCASH="$MODE" \
      VITE_RELAYER_URL=/relayer VITE_INDEXER_URL=/indexer VITE_SOLANA_RPC_URL=/solana \
      VITE_OHTTP_RELAY_URL=/ohttp-relay VITE_OHTTP_KEYS="$keys" \
      VITE_ONE_CLICK_MANAGER_PUBKEY="$manager" \
      VITE_NETWORK_LABEL="$label" \
      npx vite build --outDir dist-demo --emptyOutDir --logLevel warn)

    stop_pid host
    start_host || die "the demo host didn't start (log above)"

    echo "Opening the tunnel..."
    : > "$DIR/tunnel.log"
    nohup cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" > "$DIR/tunnel.log" 2>&1 &
    echo $! > "$DIR/tunnel.pid"
    url=""
    for _ in $(seq 1 60); do
      url=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$DIR/tunnel.log" | head -1 || true)
      [ -n "$url" ] && break
      alive tunnel || break
      sleep 1
    done
    if [ -z "$url" ]; then
      tail -20 "$DIR/tunnel.log"
      stop_pid tunnel
      # A ~/.cloudflared/config.yml turns quick tunnels off.
      die "the tunnel gave no link (log above; a ~/.cloudflared/config.yml stops quick tunnels)"
    fi
    echo "$url" > "$DIR/url"

    stop_pid watch
    nohup "$0" watch >> "$DIR/watch.log" 2>&1 &
    echo $! > "$DIR/watch.pid"

    echo
    echo "The demo is public at: $url"
    echo "  It works while this Mac is on and awake (the watcher keeps it from idle sleep; closing the lid still sleeps it)."
    echo "  ./scripts/demo_public.sh status    is everything still up"
    echo "  ./scripts/demo_public.sh down      close the link"
    ;;

  watch)
    # Run by `up`.
    caffeinate -ims -w $$ &
    log() { echo "$(date '+%F %T') $*"; }
    last_height=""
    moved_at=$(date +%s)
    mode=$(cat "$DIR/mode" 2> /dev/null || echo testnet)
    while true; do
      [ "$mode" = off ] && height="" || height=$(zebra_height || true)
      now=$(date +%s)
      if [ -n "$height" ] && [ "$height" != "$last_height" ]; then
        last_height=$height
        moved_at=$now
      elif [ "$mode" != off ] && [ $((now - moved_at)) -ge $((STALL_MINUTES * 60)) ]; then
        log "Zebra's height hasn't moved from ${last_height:-?} in $STALL_MINUTES min — restarting it"
        ./scripts/zcash_testnet.sh restart-node || log "Zebra restart failed"
        moved_at=$now
      fi
      if ! alive host; then
        log "the demo host stopped — restarting it"
        start_host > /dev/null || log "the demo host didn't restart (see host.log)"
      fi
      alive tunnel || log "the tunnel stopped: the link is dead — ./scripts/demo_public.sh down && up gives a new one"
      playground_alive || log "the playground stopped — the page can't do anything until ./scripts/demo_public.sh down && up"
      sleep 60
    done
    ;;

  status)
    if alive tunnel; then echo "Link: $(cat "$DIR/url")"; else echo "Link: closed"; fi
    for piece in host watch; do
      if alive "$piece"; then echo "$piece: running"; else echo "$piece: stopped"; fi
    done
    if playground_alive; then echo "playground: running"; else echo "playground: stopped"; fi
    height=$(zebra_height || true)
    if [ -n "$height" ]; then echo "Zebra: height $height"; else echo "Zebra: not answering"; fi
    [ -f "$DIR/watch.log" ] && tail -5 "$DIR/watch.log" | sed 's/^/  /'
    ;;

  down)
    stop_pid watch
    stop_pid tunnel
    stop_pid host
    rm -f "$DIR/url"
    echo "The public link is closed. Still running: the playground (./scripts/playground.sh down) and Zcash testnet (./scripts/zcash_testnet.sh down)."
    ;;

  *)
    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
