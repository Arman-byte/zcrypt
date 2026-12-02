// Netting a liquidity vault's window.

import { poseidonN } from "../scripts/join_split";
import { JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN } from "./op_payload";

export const RATE_SCALE = 1_000_000_000_000n;
export const NOTE_TYPE_VALUE = 0;

/// First byte of a vault operation's intent.
export const VAULT_OP_INTENT_MARKER = 0x56;

export interface VaultOpIntent {
  sumIn: bigint;
  sumOut: bigint;
  salt: bigint;
}

const MARKER = 0;
const SUM_IN = 1;
const SUM_OUT = 9;
const SALT = 17;
const U64_MAX = (1n << 64n) - 1n;

export function encodeVaultOpIntent(intent: VaultOpIntent): Buffer {
  for (const [name, value] of [["sumIn", intent.sumIn], ["sumOut", intent.sumOut]] as const) {
    if (value < 0n || value > U64_MAX) throw new Error(`${name} doesn't fit 64 bits`);
  }
  const out = Buffer.alloc(JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN);
  out[MARKER] = VAULT_OP_INTENT_MARKER;
  out.writeBigUInt64LE(intent.sumIn, SUM_IN);
  out.writeBigUInt64LE(intent.sumOut, SUM_OUT);
  Buffer.from(intent.salt.toString(16).padStart(64, "0"), "hex").copy(out, SALT);
  return out;
}

export function decodeVaultOpIntent(plaintext: Buffer): VaultOpIntent {
  if (plaintext.length !== JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN) {
    throw new Error(`a vault operation's intent is exactly ${JOIN_SPLIT_PAYLOAD_PLAINTEXT_LEN} bytes`);
  }
  if (plaintext[MARKER] !== VAULT_OP_INTENT_MARKER) throw new Error("not a vault operation's intent");
  return {
    sumIn: plaintext.readBigUInt64LE(SUM_IN),
    sumOut: plaintext.readBigUInt64LE(SUM_OUT),
    salt: BigInt("0x" + plaintext.subarray(SALT, SALT + 32).toString("hex")),
  };
}

/// One vault operation as the chain records it, plus its decrypted intent.
export interface VaultOpToNet {
  inType: number;
  outType: number;
  rate: bigint;
  /// The proof's amount digest, as the record stores it.
  amountDigest: bigint;
  intent: VaultOpIntent;
}

export interface OpenedVaultOp {
  direction: "allocate" | "redeem";
  /// Value in (allocation) or out (redemption), in the asset's base units.
  value: bigint;
  /// Shares minted (allocation) or burned (redemption).
  shares: bigint;
}

/// Checks an operation's intent against its proof and says what it did.
export async function openVaultOp(vaultId: number, op: VaultOpToNet): Promise<OpenedVaultOp> {
  const { sumIn, sumOut, salt } = op.intent;
  if ((await poseidonN(sumIn, sumOut, salt)) !== op.amountDigest) {
    throw new Error("the intent's amounts don't open this operation's amount digest");
  }
  if (sumOut !== (sumIn * op.rate) / RATE_SCALE) {
    throw new Error(`the sums don't convert at rate ${op.rate}: ${sumIn} → ${sumOut}`);
  }
  if (op.inType === NOTE_TYPE_VALUE && op.outType === vaultId) {
    return { direction: "allocate", value: sumIn, shares: sumOut };
  }
  if (op.inType === vaultId && op.outType === NOTE_TYPE_VALUE) {
    return { direction: "redeem", value: sumOut, shares: sumIn };
  }
  throw new Error(`not a conversion this vault offers: type ${op.inType} → ${op.outType}`);
}

export interface WindowNet {
  netValue: bigint;
  netShares: bigint;
  allocations: number;
  redemptions: number;
}

/// The window's net, and a check that the program will accept it.
export async function netWindow(
  vaultId: number,
  vault: { totalShares: bigint; deployed: bigint },
  ops: VaultOpToNet[]
): Promise<WindowNet> {
  const net: WindowNet = { netValue: 0n, netShares: 0n, allocations: 0, redemptions: 0 };
  for (const op of ops) {
    const opened = await openVaultOp(vaultId, op);
    if (opened.direction === "allocate") {
      net.netValue += opened.value;
      net.netShares += opened.shares;
      net.allocations++;
    } else {
      net.netValue -= opened.value;
      net.netShares -= opened.shares;
      net.redemptions++;
    }
  }
  if (!netKeepsPrice(vault, net.netValue, net.netShares)) {
    throw new Error("this net would lower the share price — were these proved against another rate?");
  }
  return net;
}

export function netKeepsPrice(
  vault: { totalShares: bigint; deployed: bigint },
  netValue: bigint,
  netShares: bigint
): boolean {
  if (vault.totalShares === 0n || vault.deployed === 0n) return netShares <= netValue;
  return netShares * vault.deployed <= netValue * vault.totalShares;
}
