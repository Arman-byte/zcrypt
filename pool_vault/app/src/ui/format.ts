import { PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { MINTS } from "../api/chain";
import { zecDecimal } from "../pool/zip321";

/// Eight decimals, as a wallet shows ZEC: a deposit has to match to the zatoshi.
export const zec = (zat: string | bigint | number) => (Number(zat) / 1e8).toFixed(8);

/// The shortest exact form, for note sizes: "0.1", "0.01".
export const zecShort = (zat: string | bigint | number) => zecDecimal(BigInt(zat));

/// A fee in basis points as a percentage, with a real minus sign for a rebate.
export function percent(bps: number): string {
  const value = (Math.abs(bps) / 100).toFixed(2);
  return bps < 0 ? `−${value}%` : `${value}%`;
}

export const shortKey = (key: string, keep = 4) => (key.length <= keep * 2 + 1 ? key : `${key.slice(0, keep)}…${key.slice(-keep)}`);

export function ago(seconds: number): string {
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  return `${Math.floor(seconds / 3600)} h ago`;
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export type Tone = "good" | "warn" | "bad";

/// How well a note hides, from how many notes share its size.
export function crowd(total: number): { tone: Tone; label: string; hint: string } {
  if (total < 10) {
    return {
      tone: "bad",
      label: "too few to hide in",
      hint: "A spend from a pool this empty is close to traceable. Waiting for more notes costs nothing.",
    };
  }
  if (total < 30) {
    return { tone: "warn", label: "thin", hint: "Waiting for more notes in this pool makes a spend harder to trace." };
  }
  return { tone: "good", label: "a good crowd", hint: "Enough notes share this pool that a spend is hard to single out." };
}

export const groupDigits = (whole: string) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/// A published price, cut to as much of it as is worth reading.
export function priceDecimal(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  const big = BigInt(whole || "0") !== 0n;
  const keep = big ? 2 : Math.max(2, fraction.search(/[1-9]/) + 4);
  const shown = fraction.slice(0, keep).replace(/0+$/, "");
  return `${groupDigits(whole || "0")}${shown ? `.${shown}` : ""}`;
}

export function invertPrice(price: string, places = 18): string {
  const [whole, fraction = ""] = price.split(".");
  const scaled = BigInt(`${whole}${fraction}` || "0");
  if (scaled === 0n) return "0";
  const quotient = 10n ** BigInt(fraction.length + places) / scaled;
  const text = quotient.toString().padStart(places + 1, "0");
  return `${text.slice(0, text.length - places)}.${text.slice(text.length - places)}`;
}

/// Base units as a whole-token amount, to two places.
export function tokenUnits(amount: string | null, decimals: number): string {
  if (amount === null) return "—";
  const scale = 10n ** BigInt(decimals);
  const value = BigInt(amount);
  const hundredths = ((value % scale) * 100n) / scale;
  return `${groupDigits((value / scale).toString())}.${hundredths.toString().padStart(2, "0")}`;
}

/// The tokens the pool holds: what each is called, and how many decimals it is written with.
const TOKENS: { mint: PublicKey; label: string; decimals: number }[] = [
  { mint: MINTS.zec, label: "ZEC", decimals: 8 },
  { mint: MINTS.usdc, label: "USDC", decimals: 6 },
  { mint: NATIVE_MINT, label: "SOL", decimals: 9 },
];

export function tokenOf(mint: PublicKey): { label: string; decimals: number } {
  const known = TOKENS.find((token) => token.mint.equals(mint));
  return known ?? { label: `${mint.toBase58().slice(0, 4)}…`, decimals: 0 };
}

export function amountOf(mint: PublicKey, units: bigint): string {
  const { label, decimals } = tokenOf(mint);
  if (decimals === 0) return `${units} of ${label}`;
  const whole = Number(units) / 10 ** decimals;
  return `${whole.toLocaleString(undefined, { maximumFractionDigits: decimals })} ${label}`;
}
