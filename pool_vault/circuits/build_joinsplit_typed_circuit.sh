#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

circom joinsplit_typed.circom --r1cs --wasm --sym --O2 -o .
npx snarkjs r1cs info joinsplit_typed.r1cs
npx snarkjs groth16 setup joinsplit_typed.r1cs pot15_final.ptau joinsplit_typed_0000.zkey
npx snarkjs zkey contribute joinsplit_typed_0000.zkey joinsplit_typed_final.zkey \
  --name="local dev contribution" -e="$(head -c 64 /dev/urandom | base64)"
npx snarkjs zkey export verificationkey joinsplit_typed_final.zkey verification_key_joinsplit_typed.json
node vk_to_rust.mjs verification_key_joinsplit_typed.json ../programs/sol_zcash_bridge/src/joinsplit_typed_verifying_key.rs

# The program's empty-tree constants, at the circuit's depth.
LEVELS=$(grep -oE 'JoinSplit\(([0-9]+),' joinsplit_typed.circom | grep -oE '[0-9]+')
node build_zero_hashes.mjs "$LEVELS" ../programs/sol_zcash_bridge/src/pool_zero_hashes.rs

node build_joinsplit_typed_input.mjs
node joinsplit_typed_js/generate_witness.js joinsplit_typed_js/joinsplit_typed.wasm \
  input_joinsplit_typed.json witness_joinsplit_typed.wtns
npx snarkjs wtns check joinsplit_typed.r1cs witness_joinsplit_typed.wtns

node build_joinsplit_typed_input.mjs input_joinsplit_typed_redeem.json redeem

echo "Built joinsplit_typed.r1cs, joinsplit_typed_final.zkey, its verifying key and the depth-$LEVELS zero hashes"
