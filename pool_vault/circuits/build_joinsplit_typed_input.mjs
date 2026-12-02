import { buildPoseidon } from "circomlibjs";
import { writeFileSync } from "fs";

const poseidon = await buildPoseidon();
const F = poseidon.F;
const H = (...xs) => F.toObject(poseidon(xs.map(BigInt)));

const LEVELS = 32;
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const RATE_SCALE = 1_000_000_000_000n;

/// Note types.
const VALUE = 0n;
const VAULT_ZEC_USDC = 7n;

const zeros = [0n];
for (let i = 1; i <= LEVELS; i++) zeros.push(H(zeros[i - 1], zeros[i - 1]));

class Tree {
  constructor() {
    this.layers = [[]];
  }
  insert(leaf) {
    this.layers[0].push(leaf);
    for (let level = 0; level < LEVELS; level++) {
      const cur = this.layers[level];
      const next = [];
      for (let i = 0; i < cur.length; i += 2) next.push(H(cur[i], i + 1 < cur.length ? cur[i + 1] : zeros[level]));
      this.layers[level + 1] = next;
    }
    return this.layers[0].length - 1;
  }
  root() {
    const top = this.layers[LEVELS];
    return top && top.length ? top[0] : zeros[LEVELS];
  }
  path(index) {
    let idx = index;
    const out = [];
    for (let level = 0; level < LEVELS; level++) {
      const cur = this.layers[level];
      const sibling = idx % 2 ? idx - 1 : idx + 1;
      out.push(sibling < cur.length ? cur[sibling] : zeros[level]);
      idx = Math.floor(idx / 2);
    }
    return out;
  }
}

const note = (amount, privateKey, blinding, type) => ({
  amount,
  privateKey,
  blinding,
  type,
  pubkey: H(privateKey),
  commitment: H(amount, H(privateKey), blinding, type),
});

const mode = process.argv[3] ?? "allocate";
const spendKey = 0x1f2e3d4c5b6a79887766554433221100n;

// A share price of 1.25 value per share: 0.8 shares per unit of value.
const rate =
  mode === "allocate" ? (RATE_SCALE * 8n) / 10n : mode === "redeem" ? (RATE_SCALE * 125n) / 100n : RATE_SCALE;
const inType = mode === "redeem" ? VAULT_ZEC_USDC : VALUE;
const outType = mode === "allocate" ? VAULT_ZEC_USDC : VALUE;

const inputs = [note(700_000_000n, spendKey, 424242n, inType), note(300_000_000n, spendKey, 434343n, inType)];

const tree = new Tree();
const leafIndices = [];
for (let i = 0; i < 11; i++) tree.insert(H(BigInt(9_000_000 + i), BigInt(i), 0n, 0n));
leafIndices.push(tree.insert(inputs[0].commitment));
for (let i = 0; i < 6; i++) tree.insert(H(BigInt(9_100_000 + i), BigInt(i), 0n, 0n));
leafIndices.push(tree.insert(inputs[1].commitment));
for (let i = 0; i < 4; i++) tree.insert(H(BigInt(9_200_000 + i), BigInt(i), 0n, 0n));

const sumIn = inputs.reduce((a, n) => a + n.amount, 0n);

let publicAmount;
let outputs;
let remainder = 0n;
if (mode === "redeem") {
  // Shares back to value.
  publicAmount = 0n;
  const value = (sumIn * rate) / RATE_SCALE;
  remainder = sumIn * rate - value * RATE_SCALE;
  outputs = [
    note(value - 1_000_000n, 0x77aabbccddeeff0011223344556677n, 515151n, outType),
    note(1_000_000n, spendKey, 525252n, outType),
  ];
} else if (mode === "allocate") {
  // Nothing crosses the boundary.
  publicAmount = 0n;
  const shares = (sumIn * rate) / RATE_SCALE;
  remainder = sumIn * rate - shares * RATE_SCALE;
  outputs = [
    note(shares - 1_000_000n, 0x77aabbccddeeff0011223344556677n, 515151n, outType),
    note(1_000_000n, spendKey, 525252n, outType),
  ];
} else {
  const owed = 10_010_000n;
  publicAmount = ((0n - owed) % FIELD + FIELD) % FIELD;
  outputs = [
    note(250_000_000n, 0x77aabbccddeeff0011223344556677n, 515151n, outType),
    note(sumIn - owed - 250_000_000n, spendKey, 525252n, outType),
  ];
}

const extDataHash = H(0xdeadbeefn, 0xfeedfacen);
const input = {
  root: tree.root().toString(),
  inType: inType.toString(),
  outType: outType.toString(),
  rate: rate.toString(),
  publicAmount: publicAmount.toString(),
  // What the conversion could not express, strictly under one unit of output.
  remainder: remainder.toString(),
  extDataHash: extDataHash.toString(),
  amountDigest:
    inType === outType ? "0" : H(sumIn, outputs.reduce((a, n) => a + n.amount, 0n), 0x5a17n).toString(),
  digestSalt: "0x5a17",
  inputNullifier: inputs.map((n, i) =>
    H(n.commitment, BigInt(leafIndices[i]), H(n.privateKey, n.commitment, BigInt(leafIndices[i]))).toString()
  ),
  outputCommitment: outputs.map((n) => n.commitment.toString()),
  inAmount: inputs.map((n) => n.amount.toString()),
  inPrivateKey: inputs.map((n) => n.privateKey.toString()),
  inBlinding: inputs.map((n) => n.blinding.toString()),
  inPathIndices: leafIndices.map((i) => i.toString()),
  inPathElements: leafIndices.map((i) => tree.path(i).map((x) => x.toString())),
  outAmount: outputs.map((n) => n.amount.toString()),
  outPubkey: outputs.map((n) => n.pubkey.toString()),
  outBlinding: outputs.map((n) => n.blinding.toString()),
};

const outfile = process.argv[2] ?? "input_joinsplit_typed.json";
writeFileSync(outfile, JSON.stringify(input, null, 2));
console.log(`Wrote ${outfile} (${mode})`);
console.log(`  type ${inType} → ${outType}, rate ${rate} / ${RATE_SCALE}`);
console.log(`  in  ${sumIn}   out ${outputs.reduce((a, n) => a + n.amount, 0n)}   publicAmount ${publicAmount}`);
