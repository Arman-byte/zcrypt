// Checks addresses against OFAC's SDN list locally (sanctioned_addresses.ts); nothing is sent to a screening service.

import { VersionedTransaction } from "@solana/web3.js";
import { SANCTIONED_ADDRESSES as list } from "./sanctioned_addresses";

const SOLANA = new Set<string>(list.solana);
const ZCASH = new Set<string>(list.zcash);

export const SANCTIONS_LIST_PUBLISHED = list.published;

export const SANCTIONED_MESSAGE =
  "This address is on the US Treasury's sanctions list (OFAC SDN), so this service can't act for it.";

export function isSanctionedSolana(address: string): boolean {
  return SOLANA.has(address);
}

/// An exact listed Zcash address. A unified address hiding a listed transparent receiver isn't caught.
export function isSanctionedZcash(address: string): boolean {
  return ZCASH.has(address.trim());
}

export function sanctionedInTransaction(serialized: Buffer): string | null {
  let keys: string[];
  try {
    keys = VersionedTransaction.deserialize(serialized).message.staticAccountKeys.map((key) => key.toBase58());
  } catch {
    return null;
  }
  return keys.find((key) => SOLANA.has(key)) ?? null;
}
