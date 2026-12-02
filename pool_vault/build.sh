#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"

set -e
mkdir -p target/idl target/types
for dir in programs/*/; do
  PROGRAM_NAME=$(basename "$dir")
  (cd "$dir" && cargo build-sbf --tools-version v1.55)
  if [ ! -f "target/deploy/${PROGRAM_NAME}.so" ]; then
    echo "error: target/deploy/${PROGRAM_NAME}.so was not produced" >&2
    exit 1
  fi
  anchor idl build -p "${PROGRAM_NAME}" \
    -o "target/idl/${PROGRAM_NAME}.json" \
    -t "target/types/${PROGRAM_NAME}.ts"
done
