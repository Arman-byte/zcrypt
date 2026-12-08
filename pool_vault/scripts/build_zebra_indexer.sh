#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

TAG=v7.0.0
REORG_WINDOW="${ZEBRA_REORG_WINDOW:-40}"
IMAGE="zebra-indexer:7.0.0-reorg$REORG_WINDOW"
SRC="$PWD/.zcash_regtest/zebra-src"

command -v docker > /dev/null && docker info > /dev/null 2>&1 || { echo "Docker isn't running" >&2; exit 1; }
[ -d "$SRC/.git" ] || git clone --quiet https://github.com/ZcashFoundation/zebra.git "$SRC"
git -C "$SRC" fetch --quiet --tags origin
git -C "$SRC" checkout --quiet --force "$TAG"
git -C "$SRC" clean -fdq

perl -pi -e 's/^FROM deps AS release$/FROM deps AS release\nARG CARGO_BUILD_JOBS=2\nENV CARGO_BUILD_JOBS=\${CARGO_BUILD_JOBS}/' "$SRC/docker/Dockerfile"
grep -q '^ENV CARGO_BUILD_JOBS' "$SRC/docker/Dockerfile" || { echo "Zebra's Dockerfile changed: no 'FROM deps AS release' stage to cap" >&2; exit 1; }

perl -pi -e "s/^pub const MAX_BLOCK_REORG_HEIGHT: u32 = 1000;\$/pub const MAX_BLOCK_REORG_HEIGHT: u32 = $REORG_WINDOW;/" "$SRC/zebra-chain/src/parameters/constants.rs"
grep -q "^pub const MAX_BLOCK_REORG_HEIGHT: u32 = $REORG_WINDOW;\$" "$SRC/zebra-chain/src/parameters/constants.rs" || { echo "Zebra's MAX_BLOCK_REORG_HEIGHT line changed: patch not applied" >&2; exit 1; }

docker build -f "$SRC/docker/Dockerfile" --target runtime \
  --build-arg "FEATURES=default-release-binaries indexer" \
  --build-arg "CARGO_BUILD_JOBS=${ZEBRA_BUILD_JOBS:-2}" \
  --build-arg "SHORT_SHA=$(git -C "$SRC" rev-parse --short HEAD)" \
  -t "$IMAGE" "$SRC"
echo "built $IMAGE"
