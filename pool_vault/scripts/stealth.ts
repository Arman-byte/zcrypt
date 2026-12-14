// Shared stealth-address helpers for the stealth wallets' receiver-hiding.

import * as nodeCrypto from "crypto";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { chacha20poly1305 } from "@noble/ciphers/chacha";
import { PublicKey } from "@solana/web3.js";

const L = ed25519.CURVE.n; // ed25519 group order
const G = ed25519.Point.BASE;

function bytesToScalarLE(buf: Uint8Array): bigint {
  let x = 0n;
  for (let i = buf.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(buf[i]);
  return x;
}
function scalarToBytesLE(x: bigint, len = 32): Buffer {
  x = ((x % L) + L) % L;
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}
function randomScalar(): bigint {
  return bytesToScalarLE(nodeCrypto.randomBytes(64)) % L;
}
function pointFromBytes(bytes: Uint8Array) {
  return ed25519.Point.fromBytes(bytes);
}
function hashToScalar(label: string, ...parts: Buffer[]): bigint {
  const h = nodeCrypto
    .createHash("sha512")
    .update(Buffer.from(label))
    .update(Buffer.concat(parts))
    .digest();
  return bytesToScalarLE(h) % L;
}

export function signWithScalar(a: bigint, pubkeyBytes: Buffer, message: Buffer): Buffer {
  const r = randomScalar();
  const Rbytes = Buffer.from(G.multiply(r).toBytes());
  const k =
    bytesToScalarLE(
      nodeCrypto.createHash("sha512").update(Buffer.concat([Rbytes, pubkeyBytes, message])).digest()
    ) % L;
  const S = (r + k * a) % L;
  return Buffer.concat([Rbytes, scalarToBytesLE(S)]);
}

export interface MetaAddress {
  spendScalar: bigint;
  spendPub: Buffer;
  viewPriv: bigint;
  viewPub: Buffer;
}

/// Domain tags separating the stealth keys from every other secret derived from the same note seed.
export const VIEW_KEY_DST = "zcrypt/stealth-view-key/v1";
export const SPEND_KEY_DST = "zcrypt/stealth-spend-key/v1";

export function deriveMetaAddress(noteSeed: Buffer): MetaAddress {
  return metaAddressFrom(hashToScalar(SPEND_KEY_DST, noteSeed), hashToScalar(VIEW_KEY_DST, noteSeed));
}

function metaAddressFrom(spendScalar: bigint, viewPriv: bigint): MetaAddress {
  if (viewPriv === 0n || spendScalar === 0n) throw new Error("derived stealth key is zero");
  return {
    spendScalar,
    spendPub: Buffer.from(G.multiply(spendScalar).toBytes()),
    viewPriv,
    viewPub: Buffer.from(G.multiply(viewPriv).toBytes()),
  };
}

export interface StealthPayment {
  ephemeralPubkey: Buffer;
  destination: PublicKey;
}

/// Sender/relayer side — needs only the recipient's two PUBLIC keys, no interaction with them.
export function deriveStealthPayment(spendPub: Buffer, viewPub: Buffer): StealthPayment {
  return stealthPaymentFrom(randomScalar(), spendPub, viewPub);
}

/// Domain tag for the one-time key of a withdrawal to the user's own stealth wallet.
export const STEALTH_EPHEMERAL_DST = "zcrypt/stealth-ephemeral/v1";

export function deriveOwnStealthPayment(noteSeed: Buffer, meta: MetaAddress, index: number): StealthPayment {
  return derivePaymentFromSeed(STEALTH_EPHEMERAL_DST, noteSeed, meta, index);
}

/// Domain tag for the wallets NEAR Intents pays ZEC into on the way in.
export const STEALTH_INBOUND_DST = "zcrypt/stealth-inbound/v1";

export function deriveInboundStealthPayment(noteSeed: Buffer, meta: MetaAddress, index: number): StealthPayment {
  return derivePaymentFromSeed(STEALTH_INBOUND_DST, noteSeed, meta, index);
}

/// Which numbering a stealth wallet belongs to.
export type StealthPurpose = "withdrawal" | "inbound";

export function deriveStealthPaymentFor(
  purpose: StealthPurpose,
  noteSeed: Buffer,
  meta: MetaAddress,
  index: number
): StealthPayment {
  return purpose === "inbound"
    ? deriveInboundStealthPayment(noteSeed, meta, index)
    : deriveOwnStealthPayment(noteSeed, meta, index);
}

function derivePaymentFromSeed(tag: string, noteSeed: Buffer, meta: MetaAddress, index: number): StealthPayment {
  if (!Number.isInteger(index) || index < 0 || index > 0xffff_ffff) throw new Error("a stealth wallet index must be a u32");
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32LE(index);
  const r = hashToScalar(tag, noteSeed, suffix);
  if (r === 0n) throw new Error("derived stealth one-time key is zero");
  return stealthPaymentFrom(r, meta.spendPub, meta.viewPub);
}

export function ownStealthWallet(noteSeed: Buffer, meta: MetaAddress, index: number): StealthPayment & { scalar: bigint } {
  const payment = deriveOwnStealthPayment(noteSeed, meta, index);
  const scalar = tryRecoverStealthScalar(meta, payment.ephemeralPubkey, payment.destination);
  if (scalar === null) throw new Error("the meta-address doesn't belong to this seed");
  return { ...payment, scalar };
}

function stealthPaymentFrom(r: bigint, spendPub: Buffer, viewPub: Buffer): StealthPayment {
  const R = G.multiply(r);
  const sharedSecret = pointFromBytes(viewPub).multiply(r);
  const s = hashToScalar("stealth-shared-secret-v1", Buffer.from(sharedSecret.toBytes()));
  const destinationPoint = pointFromBytes(spendPub).add(G.multiply(s));
  return {
    ephemeralPubkey: Buffer.from(R.toBytes()),
    destination: new PublicKey(Buffer.from(destinationPoint.toBytes())),
  };
}

export function tryRecoverStealthScalar(
  meta: MetaAddress,
  ephemeralPubkey: Buffer,
  destination: PublicKey
): bigint | null {
  const R = pointFromBytes(ephemeralPubkey);
  const sharedSecret = R.multiply(meta.viewPriv);
  const s = hashToScalar("stealth-shared-secret-v1", Buffer.from(sharedSecret.toBytes()));
  const candidate = pointFromBytes(meta.spendPub).add(G.multiply(s));
  if (!sameBytes(candidate.toBytes(), destination.toBytes())) return null;
  return (meta.spendScalar + s) % L;
}

/// Byte comparison that doesn't care which `Buffer` either side came from.
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const X25519_SPKI_DER_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export function genX25519Keypair() {
  return nodeCrypto.generateKeyPairSync("x25519");
}
export function rawX25519Pubkey(pubKey: nodeCrypto.KeyObject): Buffer {
  const der = pubKey.export({ type: "spki", format: "der" }) as Buffer;
  return der.subarray(der.length - 32);
}
export function x25519PubkeyFromRaw(raw32: Buffer): nodeCrypto.KeyObject {
  return nodeCrypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_DER_PREFIX, raw32]),
    format: "der",
    type: "spki",
  });
}
function deriveEnvelopeKey(sharedSecret: Buffer, ephemeralPubKeyRaw: Buffer): Buffer {
  return nodeCrypto.createHash("sha256").update(Buffer.concat([sharedSecret, ephemeralPubKeyRaw])).digest();
}

export interface ComplianceEnvelope {
  ephemeralPubkey: Buffer; // 32 bytes, raw X25519
  iv: Buffer; // 12 bytes
  ciphertext: Buffer; // 32 bytes (plaintext is always exactly spend_pub)
  tag: Buffer; // 16 bytes
}

export function encryptComplianceEnvelope(
  complianceViewingPubkeyRaw: Buffer,
  spendPub: Buffer,
  /// Fresh and random unless the sender must be able to derive it again (a join-split's, `scripts/payout.ts`).
  ephemeralPrivate: Uint8Array = x25519.utils.randomPrivateKey()
): ComplianceEnvelope {
  if (complianceViewingPubkeyRaw.length !== 32) throw new Error("the federation's key must be 32 raw X25519 bytes");
  const ephemeralPubkeyRaw = Buffer.from(x25519.getPublicKey(ephemeralPrivate));
  const sharedSecret = Buffer.from(x25519.getSharedSecret(ephemeralPrivate, complianceViewingPubkeyRaw));
  const key = deriveEnvelopeKey(sharedSecret, ephemeralPubkeyRaw);
  const iv = nodeCrypto.randomBytes(12);
  // noble appends the 16-byte tag to the ciphertext; the envelope keeps them apart.
  const sealed = chacha20poly1305(key, iv).encrypt(spendPub);
  const ciphertext = Buffer.from(sealed.subarray(0, sealed.length - 16));
  const tag = Buffer.from(sealed.subarray(sealed.length - 16));
  return { ephemeralPubkey: ephemeralPubkeyRaw, iv, ciphertext, tag };
}

/// The envelope's X25519 shared secret, as the federation computes it.
export function complianceSharedSecret(federationPrivateKey: nodeCrypto.KeyObject, ephemeralPubkeyRaw: Buffer): Buffer {
  return nodeCrypto.diffieHellman({ privateKey: federationPrivateKey, publicKey: x25519PubkeyFromRaw(ephemeralPubkeyRaw) });
}

/// The same secret, as the sender computes it from its ephemeral key.
export function senderSharedSecret(ephemeralPrivate: Uint8Array, complianceViewingPubkeyRaw: Buffer): Buffer {
  return Buffer.from(x25519.getSharedSecret(ephemeralPrivate, complianceViewingPubkeyRaw));
}

/// Opens an envelope from its shared secret: how a sender reads back its own intent.
export function openComplianceEnvelope(sharedSecret: Buffer, envelope: ComplianceEnvelope): Buffer {
  const key = deriveEnvelopeKey(sharedSecret, envelope.ephemeralPubkey);
  const decipher = nodeCrypto.createDecipheriv("chacha20-poly1305", key, envelope.iv, { authTagLength: 16 });
  decipher.setAuthTag(envelope.tag);
  return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
}

export function decryptComplianceEnvelope(
  federationPrivateKey: nodeCrypto.KeyObject,
  envelope: ComplianceEnvelope
): Buffer {
  const ephemeralPubkey = x25519PubkeyFromRaw(envelope.ephemeralPubkey);
  const sharedSecret = nodeCrypto.diffieHellman({
    privateKey: federationPrivateKey,
    publicKey: ephemeralPubkey,
  });
  const key = deriveEnvelopeKey(sharedSecret, envelope.ephemeralPubkey);
  const decipher = nodeCrypto.createDecipheriv("chacha20-poly1305", key, envelope.iv, { authTagLength: 16 });
  decipher.setAuthTag(envelope.tag);
  return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
}
