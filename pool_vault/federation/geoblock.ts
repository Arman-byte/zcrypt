// Refusing visitors from comprehensively sanctioned places, by the country Cloudflare puts on each
// request (`CF-IPCountry`). Counsel sets the final list before mainnet. Nothing about a visitor is kept.

import type { IncomingHttpHeaders } from "http";

/// OFAC's comprehensive embargoes: Cuba, Iran, North Korea, Syria. Crimea, Donetsk and Luhansk are
/// sanctioned too, but a country header can't tell them apart from the rest of Ukraine.
export const DEFAULT_BLOCKED_COUNTRIES = ["CU", "IR", "KP", "SY"];

export const GEOBLOCK_MESSAGE =
  "zcrypt isn't available in your region: it can't serve places under US sanctions (Cuba, Iran, North Korea, Syria).";

/// `GEOBLOCK_COUNTRIES`: unset for the default list, "off" for none, or ISO codes separated by commas.
export function geoblockFromEnv(value: string | undefined): Set<string> {
  if (value === undefined || value.trim() === "") return new Set(DEFAULT_BLOCKED_COUNTRIES);
  if (value.trim().toLowerCase() === "off") return new Set();
  const codes = value.split(",").map((code) => code.trim().toUpperCase());
  for (const code of codes) {
    if (!/^[A-Z]{2}$/.test(code)) throw new Error(`GEOBLOCK_COUNTRIES: "${code}" isn't a two-letter country code`);
  }
  return new Set(codes);
}

/// Whether the request comes from a blocked country. No header (a local request) or Cloudflare's
/// "XX" (unknown) and "T1" (Tor) are let through: Tor is a supported way in, not a place.
export function blockedCountry(headers: IncomingHttpHeaders, blocked: Set<string>): boolean {
  const raw = headers["cf-ipcountry"];
  const country = (Array.isArray(raw) ? raw[0] : raw)?.trim().toUpperCase();
  return country !== undefined && blocked.has(country);
}
