// Adversarial tests for the TYPED join-split's new rules.
import { readFile } from "fs/promises";
import { buildPoseidon } from "circomlibjs";
import * as snarkjs from "snarkjs";

const poseidon = await buildPoseidon();
const F = poseidon.F;
const H = (...xs) => F.toObject(poseidon(xs.map(BigInt)));
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const RATE_SCALE = 1_000_000_000_000n;

const wasm = { type: "mem", data: new Uint8Array(await readFile("joinsplit_typed_js/joinsplit_typed.wasm")) };
const valid = JSON.parse(await readFile("input_joinsplit_typed.json", "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const commit = (amount, pubkey, blinding, type) => H(amount, pubkey, blinding, type).toString();

let failures = 0;

/// Recomputes the amount digest from the amounts as they now stand.
const redigest = (input) => {
  const sum = (xs) => xs.reduce((a, x) => a + BigInt(x), 0n);
  input.amountDigest =
    input.inType === input.outType ? "0" : H(sum(input.inAmount), sum(input.outAmount), input.digestSalt).toString();
  return input;
};

async function witness(input) {
  const captured = [];
  const real = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = (chunk) => (captured.push(String(chunk)), true);
  process.stderr.write = (chunk) => (captured.push(String(chunk)), true);
  try {
    await snarkjs.wtns.calculate(input, wasm, { type: "mem" });
  } catch (err) {
    const lines = [...captured.join("").matchAll(/Error in template (\S+?)_\d+ line: (\d+)/g)];
    err.constraint = lines.length ? `${lines[0][1]}:${lines[0][2]}` : "";
    throw err;
  } finally {
    process.stdout.write = real.out;
    process.stderr.write = real.err;
  }
}

async function rejects(name, mutate, { keepDigest = false } = {}) {
  const input = clone(valid);
  mutate(input);
  if (!keepDigest) redigest(input);
  try {
    await witness(input);
    console.log(`  ✗ ${name}\n      the prover ACCEPTED it — this is a hole, not a test failure`);
    failures++;
  } catch (err) {
    console.log(`  ✓ ${name}${err.constraint ? `\n      stopped by ${err.constraint}` : ""}`);
  }
}

/// Like `rejects`, for an input built from scratch rather than mutated.
async function rejectsInput(name, input) {
  try {
    await witness(input);
    console.log(`  ✗ ${name}\n      the prover ACCEPTED it`);
    failures++;
  } catch (err) {
    console.log(`  ✓ ${name}${err.constraint ? `\n      stopped by ${err.constraint}` : ""}`);
  }
}

async function accepts(name, mutate) {
  const input = clone(valid);
  mutate(input);
  redigest(input);
  try {
    await witness(input);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.log(`  ✗ ${name}\n      the prover REFUSED honest input: ${err.message?.split("\n")[0]}`);
    failures++;
  }
}

console.log("\njoinsplit_typed.circom — the rate cannot be used to mint\n");

await rejects("a made-up rate on a conversion: the same notes, more shares", (input) => {
  const better = (BigInt(input.rate) * 2n).toString();
  const shares = (2_000_000_000n * BigInt(better)) / RATE_SCALE / 2n;
  void shares;
  input.rate = better;
  // The outputs still have to balance against the rate, so the attacker doubles them too.
  const total = (BigInt(input.inAmount[0]) + BigInt(input.inAmount[1])) * BigInt(better) / RATE_SCALE;
  input.outAmount[0] = (total - 1_000_000n).toString();
  input.outAmount[1] = "1000000";
  input.outputCommitment[0] = commit(input.outAmount[0], input.outPubkey[0], input.outBlinding[0], input.outType);
  input.outputCommitment[1] = commit(input.outAmount[1], input.outPubkey[1], input.outBlinding[1], input.outType);
  input.outAmount[1] = "2000000";
  input.outputCommitment[1] = commit(input.outAmount[1], input.outPubkey[1], input.outBlinding[1], input.outType);
});

await rejects("a rate other than the scale on a SAME-type spend", (input) => {
  // An ordinary transfer that claims a conversion rate would mint or burn.
  input.outType = input.inType;
  input.rate = (RATE_SCALE * 2n).toString();
});

await rejects("a zero rate, which would burn the inputs silently", (input) => {
  input.rate = "0";
  input.outAmount[0] = "0";
  input.outAmount[1] = "0";
  input.outputCommitment[0] = commit("0", input.outPubkey[0], input.outBlinding[0], input.outType);
  input.outputCommitment[1] = commit("0", input.outPubkey[1], input.outBlinding[1], input.outType);
});

await rejects("a rate past 64 bits, chosen to wrap the balance around the field", (input) => {
  input.rate = (1n << 64n).toString();
});

console.log("\njoinsplit_typed.circom — a conversion may not also cross the boundary\n");

await rejects("converting AND taking value out in one operation", (input) => {
  input.publicAmount = ((FIELD - 1_000n) % FIELD).toString();
});

console.log("\njoinsplit_typed.circom — a type is not a suggestion\n");

await rejects("spending a value note as if it were a share", (input) => {
  // The type is inside the commitment, so a note of one type simply is not in the tree under another.
  input.inType = "7";
});

await rejects("outputs that don't match the declared output type", (input) => {
  input.outputCommitment[0] = commit(input.outAmount[0], input.outPubkey[0], input.outBlinding[0], "99");
});

console.log("\njoinsplit_typed.circom — the remainder\n");

await rejects("a remainder at or above one unit of output, which would under-mint", (input) => {
  const shares = BigInt(input.outAmount[0]) + BigInt(input.outAmount[1]);
  const total = (BigInt(input.inAmount[0]) + BigInt(input.inAmount[1])) * BigInt(input.rate);
  input.outAmount[0] = (BigInt(input.outAmount[0]) - 1n).toString();
  input.outputCommitment[0] = commit(input.outAmount[0], input.outPubkey[0], input.outBlinding[0], input.outType);
  input.remainder = (total - (shares - 1n) * RATE_SCALE).toString();
});

await rejects("a remainder on a SAME-type spend, which would burn value quietly", (input) => {
  input.outType = input.inType;
  input.rate = RATE_SCALE.toString();
  const sumIn = BigInt(input.inAmount[0]) + BigInt(input.inAmount[1]);
  input.publicAmount = "0";
  input.outAmount[0] = "1";
  input.outAmount[1] = (sumIn - 2n).toString();
  for (const i of [0, 1]) {
    input.outputCommitment[i] = commit(input.outAmount[i], input.outPubkey[i], input.outBlinding[i], input.inType);
  }
  input.remainder = RATE_SCALE.toString();
});

console.log("\njoinsplit_typed.circom — the amount digest binds the intent\n");

await rejects("a digest claiming a smaller allocation than the one proved", (input) => {
  const sumOut = BigInt(input.outAmount[0]) + BigInt(input.outAmount[1]);
  input.amountDigest = H(10n, sumOut, input.digestSalt).toString();
}, { keepDigest: true });

await rejects("the right sums under a different salt", (input) => {
  const sum = (xs) => xs.reduce((a, x) => a + BigInt(x), 0n);
  input.amountDigest = H(sum(input.inAmount), sum(input.outAmount), 1n).toString();
}, { keepDigest: true });

await rejects("a digest on a SAME-type spend, where the rule is off and zero is required", (input) => {
  input.outType = input.inType;
  input.rate = RATE_SCALE.toString();
  input.remainder = "0";
  const sumIn = BigInt(input.inAmount[0]) + BigInt(input.inAmount[1]);
  input.outAmount[0] = "1";
  input.outAmount[1] = (sumIn - 1n).toString();
  for (const i of [0, 1]) {
    input.outputCommitment[i] = commit(input.outAmount[i], input.outPubkey[i], input.outBlinding[i], input.inType);
  }
  input.amountDigest = H(sumIn, sumIn, input.digestSalt).toString();
}, { keepDigest: true });

console.log("\njoinsplit_typed.circom — what must still work\n");

{
  const name = "★ an awkward rate: a vault priced at a third";
  const input = clone(valid);
  const awkward = RATE_SCALE / 3n;
  const sumIn = BigInt(input.inAmount[0]) + BigInt(input.inAmount[1]);
  const shares = (sumIn * awkward) / RATE_SCALE;
  input.rate = awkward.toString();
  input.remainder = (sumIn * awkward - shares * RATE_SCALE).toString();
  input.outAmount[0] = (shares - 7n).toString();
  input.outAmount[1] = "7";
  for (const i of [0, 1]) {
    input.outputCommitment[i] = commit(input.outAmount[i], input.outPubkey[i], input.outBlinding[i], input.outType);
  }
  redigest(input);
  try {
    await witness(input);
    console.log(`  ✓ ${name}\n      ${sumIn} at ${awkward}/${RATE_SCALE} → ${shares}, remainder ${input.remainder}`);
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${err.message?.split("\n")[0]}`);
    failures++;
  }
}


await accepts("the allocation itself: value becomes shares, nothing published", (input) => {
  void input;
});

await accepts("an ordinary same-type spend, exactly as phase 2 did", (input) => {
  input.outType = input.inType;
  input.rate = RATE_SCALE.toString();
  input.remainder = "0";
  const owed = 10_010_000n;
  const sumIn = BigInt(input.inAmount[0]) + BigInt(input.inAmount[1]);
  input.publicAmount = ((0n - owed) % FIELD + FIELD) % FIELD;
  input.outAmount[0] = "250000000";
  input.outAmount[1] = (sumIn - owed - 250_000_000n).toString();
  for (const i of [0, 1]) {
    input.outputCommitment[i] = commit(input.outAmount[i], input.outPubkey[i], input.outBlinding[i], input.inType);
  }
});

{
  const name = "a redemption: shares become value at the published rate";
  try {
    const redeem = JSON.parse(await readFile("input_joinsplit_typed_redeem.json", "utf8"));
    await witness(redeem);
    console.log(`  ✓ ${name}`);
    await rejectsInput(`${name} — but not at a rate of your choosing`, redigest({
      ...redeem,
      rate: (BigInt(redeem.rate) * 2n).toString(),
    }));
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${err.message?.split("\n")[0]}`);
    failures++;
  }
}

console.log(failures === 0 ? "\nall good\n" : `\n${failures} problem(s)\n`);
process.exit(failures === 0 ? 0 : 1);
