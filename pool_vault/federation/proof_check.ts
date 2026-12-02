import { readFileSync } from "fs";
import * as path from "path";
import * as snarkjs from "snarkjs";

const BN254_BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const SILENT_LOGGER = { debug() {}, info() {}, warn() {}, error() {} };

const toBigInt = (bytes: number[]) => BigInt("0x" + Buffer.from(bytes).toString("hex"));
const fieldString = (bytes: number[]) => toBigInt(bytes).toString();

/// The snarkjs proof object behind the program's byte encoding.
export function decodePoolProof(encoded: { proofA: number[]; proofB: number[]; proofC: number[] }) {
  const { proofA: a, proofB: b, proofC: c } = encoded;
  const negatedAy = toBigInt(a.slice(32, 64)) % BN254_BASE_FIELD;
  return {
    protocol: "groth16",
    curve: "bn128",
    pi_a: [fieldString(a.slice(0, 32)), ((BN254_BASE_FIELD - negatedAy) % BN254_BASE_FIELD).toString(), "1"],
    pi_b: [
      [fieldString(b.slice(32, 64)), fieldString(b.slice(0, 32))],
      [fieldString(b.slice(96, 128)), fieldString(b.slice(64, 96))],
      ["1", "0"],
    ],
    pi_c: [fieldString(c.slice(0, 32)), fieldString(c.slice(32, 64)), "1"],
  };
}

/// Matches the circuit's `rateScale` and the program's `VAULT_RATE_SCALE`.
const RATE_SCALE = 1_000_000_000_000n;

export interface EncodedJoinSplitProof {
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  proofA: number[];
  proofB: number[];
  proofC: number[];
}

/// Local verification of a join-split, from the exact bytes the program receives.
export class JoinSplitProofVerifier {
  private readonly verificationKey: unknown;

  constructor(verificationKey?: unknown) {
    this.verificationKey =
      verificationKey ??
      JSON.parse(
        readFileSync(path.join(__dirname, "..", "circuits", "verification_key_joinsplit_typed.json"), "utf8")
      );
  }

  async verify(
    encoded: EncodedJoinSplitProof,
    publicAmount: bigint,
    extDataHash: bigint,
    options?: { inType?: bigint; outType?: bigint; rate?: bigint; amountDigest?: bigint }
  ): Promise<boolean> {
    const publicSignals = [
      fieldString(encoded.root),
      (options?.inType ?? 0n).toString(),
      (options?.outType ?? 0n).toString(),
      (options?.rate ?? RATE_SCALE).toString(),
      publicAmount.toString(),
      extDataHash.toString(),
      ...encoded.nullifiers.map(fieldString),
      ...encoded.commitments.map(fieldString),
      (options?.amountDigest ?? 0n).toString(),
    ];
    try {
      return await snarkjs.groth16.verify(this.verificationKey, publicSignals, decodePoolProof(encoded), SILENT_LOGGER);
    } catch {
      return false;
    }
  }
}
