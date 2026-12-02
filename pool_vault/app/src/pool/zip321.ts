const ZAT_PER_ZEC = 100_000_000n;
const MAX_MEMO_BYTES = 512;

export function zecDecimal(zat: bigint): string {
  if (zat < 0n) throw new Error("an amount can't be negative");
  const whole = zat / ZAT_PER_ZEC;
  const fraction = (zat % ZAT_PER_ZEC).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/// `zcash:<address>?amount=<ZEC>&memo=<base64url>` for a single payment.
export function paymentRequestUri({
  address,
  amountZat,
  memoText,
}: {
  address: string;
  amountZat: bigint | string;
  memoText?: string;
}): string {
  if (!/^[a-z0-9]+$/i.test(address) || (!address.startsWith("t") && /[A-Z]/.test(address))) {
    throw new Error("a Zcash address is letters and digits only, and lower-case unless transparent");
  }
  const amount = `zcash:${address}?amount=${zecDecimal(BigInt(amountZat))}`;
  if (memoText === undefined) return amount;
  if (address.startsWith("t")) throw new Error("a transparent address can't carry a memo");
  const memo = Buffer.from(memoText, "utf8");
  if (memo.length > MAX_MEMO_BYTES) throw new Error(`the memo is over ${MAX_MEMO_BYTES} bytes`);
  const base64url = memo.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${amount}&memo=${base64url}`;
}
