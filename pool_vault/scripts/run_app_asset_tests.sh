#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npx ts-mocha -p ./tsconfig.json --paths -t 200000 --exit tests/app_asset_sync.ts
