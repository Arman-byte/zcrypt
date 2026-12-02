export const COMMON_SIZES: Record<string, string[]> = {
  ZEC: ["0.01", "0.05", "0.1", "0.5", "1"],
  SOL: ["0.1", "0.5", "1", "5", "10"],
  USDC: ["1", "5", "10", "100", "1000"],
};

/// A decimal string as base units, exactly — no float in between.
export function decimalUnits(text: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (!match) throw new Error(`"${text}" is not an amount`);
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new Error(`"${text}" has more than ${decimals} decimal places`);
  return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/// A token's common sizes in base units, or none when it has no list.
export function commonSizeUnits(label: string, decimals: number): bigint[] {
  return (COMMON_SIZES[label] ?? []).map((size) => decimalUnits(size, decimals));
}

/// The smallest common size of at least `atLeast`, or `atLeast` itself when none is that large.
export function commonSizeAtLeast(sizes: bigint[], atLeast: bigint): bigint {
  return [...sizes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).find((size) => size >= atLeast) ?? atLeast;
}
