/// What a payout address must look like before the app will prove anything.
export function zcashAddressProblem(address: string, prefixes: string[] = ["u1"]): string | null {
  const trimmed = address.trim();
  if (trimmed === "") return "Enter the shielded address you want to be paid at.";
  if (/[^a-z0-9]/.test(trimmed)) return "A Zcash address is lower-case letters and digits only — check for a stray space or line break.";
  if (!/^u/.test(trimmed)) {
    return "Only unified addresses (starting with 'u') can be paid privately. A transparent or legacy Sapling address would make the payout public.";
  }
  // Network last, so a transparent address hears why it can't be used first.
  if (!prefixes.some((prefix) => trimmed.startsWith(prefix))) {
    return `That address is for another Zcash network — this one pays ${prefixes.map((prefix) => `${prefix}…`).join(", ")} addresses.`;
  }
  if (trimmed.length < 60) return "That looks too short for a unified address.";
  return null;
}
