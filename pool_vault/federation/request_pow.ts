// Proof-of-work stamps for the relayer's anonymous routes.

import { createHash } from "crypto";

export const POW_DST = "zcrypt/relayer-pow/v1";
/// Lower-case, as Node reports incoming header names.
export const POW_HEADER = "x-relayer-pow";

export interface PowPolicy {
  /// Leading zero bits a stamp's digest must have. 0 disables the check.
  difficultyBits: number;
  /// Width of a time bucket.
  bucketSeconds: number;
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();

function bucketAt(nowMs: number, policy: PowPolicy): number {
  return Math.floor(nowMs / 1000 / policy.bucketSeconds);
}

function stampDigest(bucket: number, bodyHash: Buffer, nonce: string): Buffer {
  const bucketBytes = Buffer.alloc(8);
  bucketBytes.writeBigUInt64LE(BigInt(bucket));
  return createHash("sha256").update(POW_DST).update(bucketBytes).update(bodyHash).update(nonce).digest();
}

export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (const byte of bytes) {
    if (byte !== 0) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}

/// Client side: finds a stamp for exactly these body bytes.
export function solvePow(body: Buffer | string, policy: PowPolicy, nowMs = Date.now()): string {
  const bucket = bucketAt(nowMs, policy);
  const bodyHash = sha256(body);
  for (let nonce = 0; ; nonce++) {
    if (leadingZeroBits(stampDigest(bucket, bodyHash, String(nonce))) >= policy.difficultyBits) return `${bucket}.${nonce}`;
  }
}

/// Server side: why `stamp` doesn't pay for `body`, or null if it does.
export function powProblem(stamp: string | undefined, body: Buffer, policy: PowPolicy, nowMs = Date.now()): string | null {
  if (policy.difficultyBits <= 0) return null;
  if (!stamp) return `missing ${POW_HEADER} header`;
  const match = /^(\d{1,15})\.(\d{1,20})$/.exec(stamp);
  if (!match) return `malformed ${POW_HEADER} header`;
  const bucket = Number(match[1]);
  if (Math.abs(bucket - bucketAt(nowMs, policy)) > 1) return "proof-of-work stamp has expired";
  if (leadingZeroBits(stampDigest(bucket, sha256(body), match[2])) < policy.difficultyBits) {
    return "proof-of-work stamp is insufficient for this request";
  }
  return null;
}
