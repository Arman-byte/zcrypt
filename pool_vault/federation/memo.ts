const BN254_SCALAR_FIELD = BigInt(
  "21888242871839275222246405745257275088548364400416034343698204186575808495617"
);
const MAX_MEMO_BYTES = 512;
/// Bech32m, as unified addresses are written: lowercase letters and digits.
const ADDRESS = "[a-z0-9]{1,500}";

export const STOCK_TOPUP_MEMO = "zpool1:stock";

export function memoRefundAddress(memo: string | null): string | null {
  if (memo === null) return null;
  const match = new RegExp(`^zpool[12]:[^:]*:[^:]*:(${ADDRESS})$`).exec(memo.trim());
  return match ? match[1] : null;
}

export interface AssetDepositMemo {
  assetId: number;
  /// The recipient's note address: `Poseidon(spendKey)` then their X25519 viewing key, 32 bytes each.
  notePubkey: Buffer;
  viewPubkey: Buffer;
  refundAddress?: string;
}

export function encodeAssetDepositMemo({
  assetId,
  notePubkey,
  viewPubkey,
  refundAddress,
}: AssetDepositMemo): string {
  if (!Number.isInteger(assetId) || assetId < 0 || assetId > 255) throw new Error("assetId must fit in a u8");
  if (notePubkey.length !== 32 || viewPubkey.length !== 32) throw new Error("a note address is two 32-byte keys");
  if (refundAddress !== undefined && !new RegExp(`^${ADDRESS}$`).test(refundAddress)) {
    throw new Error("refund address must be a lowercase bech32m Zcash address");
  }
  const address = `${notePubkey.toString("hex")}${viewPubkey.toString("hex")}`;
  const memo = `zpool2:${assetId}:${address}${refundAddress === undefined ? "" : `:${refundAddress}`}`;
  if (Buffer.byteLength(memo) > MAX_MEMO_BYTES) throw new Error(`memo exceeds ${MAX_MEMO_BYTES} bytes`);
  return memo;
}

/// Null for anything that isn't a valid asset deposit memo.
export function parseAssetDepositMemo(memo: string): AssetDepositMemo | null {
  const match = new RegExp(`^zpool2:(\\d{1,3}):([0-9a-f]{128})(?::(${ADDRESS}))?$`).exec(memo.trim());
  if (!match) return null;
  const assetId = Number(match[1]);
  if (assetId > 255) return null;
  const address = Buffer.from(match[2], "hex");
  const notePubkey = address.subarray(0, 32);
  if (BigInt(`0x${notePubkey.toString("hex")}`) >= BN254_SCALAR_FIELD) return null;
  return {
    assetId,
    notePubkey,
    viewPubkey: address.subarray(32, 64),
    ...(match[3] === undefined ? {} : { refundAddress: match[3] }),
  };
}
