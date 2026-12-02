// The wallet's seed — so losing your browser storage doesn't lose your money.

import { createHash } from "crypto";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";

/// The exact message a wallet signs to produce its note seed.
export const NOTE_SEED_MESSAGE =
  "zcrypt: derive my private pool notes (v1)\n" +
  "\n" +
  "Signing this proves you own this wallet and generates the keys that control " +
  "your shielded deposits. It does not approve any transaction and moves no funds.\n" +
  "\n" +
  "WARNING: anyone who obtains this signature can spend every deposit you make. " +
  "Only sign it in an app you trust, and never share the result.";

const SEED_DST = "zcrypt/note-seed/v1";

/// Turns a wallet's signature over `NOTE_SEED_MESSAGE` into a note seed.
export function deriveNoteSeed(signature: Uint8Array): Buffer {
  if (signature.length < 32) throw new Error("signature is too short to be a note seed");
  return createHash("sha512").update(Buffer.concat([Buffer.from(SEED_DST), Buffer.from(signature)])).digest();
}

/// Note seed for a wallet held as a `Keypair` (CLI, scripts, tests).
export function noteSeedFromKeypair(keypair: Keypair): Buffer {
  return deriveNoteSeed(nacl.sign.detached(Buffer.from(NOTE_SEED_MESSAGE), keypair.secretKey));
}
