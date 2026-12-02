// Deterministic stealth view keys.

import { assert } from "chai";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";

import {
  STEALTH_EPHEMERAL_DST,
  VIEW_KEY_DST,
  decryptComplianceEnvelope,
  deriveMetaAddress,
  deriveOwnStealthPayment,
  deriveStealthPayment,
  encryptComplianceEnvelope,
  genX25519Keypair,
  ownStealthWallet,
  rawX25519Pubkey,
  signWithScalar,
  tryRecoverStealthScalar,
} from "../scripts/stealth";
import * as stealth from "../scripts/stealth";
import { NOTE_SEED_MESSAGE, deriveNoteSeed } from "../scripts/note_derivation";

const seedFor = (wallet: Keypair) =>
  deriveNoteSeed(nacl.sign.detached(Buffer.from(NOTE_SEED_MESSAGE), wallet.secretKey));

describe("deterministic stealth view keys", () => {
  it("rebuilds the identical meta-address from the wallet alone", () => {
    const wallet = Keypair.generate();
    const original = deriveMetaAddress(seedFor(wallet));
    const restored = deriveMetaAddress(seedFor(wallet));

    assert.equal(restored.viewPriv, original.viewPriv);
    assert.deepEqual(restored.viewPub, original.viewPub);
    assert.deepEqual(restored.spendPub, original.spendPub);
  });

  it("different wallets get different view keys", () => {
    const a = Keypair.generate();
    const b = Keypair.generate();
    assert.notEqual(deriveMetaAddress(seedFor(a)).viewPriv, deriveMetaAddress(seedFor(b)).viewPriv);
  });

  it("the view key is not the spend key", () => {
    const wallet = Keypair.generate();
    const meta = deriveMetaAddress(seedFor(wallet));
    assert.notEqual(meta.viewPriv, meta.spendScalar);
    assert.notDeepEqual(meta.viewPub, meta.spendPub);
  });

  it("recovers the spend scalar for a payment after full state loss", () => {
    const wallet = Keypair.generate();
    const announced = deriveMetaAddress(seedFor(wallet));

    // A sender pays the published meta-address.
    const payment = deriveStealthPayment(announced.spendPub, announced.viewPub);

    const restored = deriveMetaAddress(seedFor(wallet));
    const scalar = tryRecoverStealthScalar(restored, payment.ephemeralPubkey, payment.destination);

    assert.isNotNull(scalar, "the restored client must recover the stealth spend scalar");
  });

  it("the right spend key with any other view key cannot recover a payment", () => {
    const wallet = Keypair.generate();
    const announced = deriveMetaAddress(seedFor(wallet));
    const payment = deriveStealthPayment(announced.spendPub, announced.viewPub);

    const wrongViewKey = deriveMetaAddress(seedFor(Keypair.generate()));
    assert.isNull(
      tryRecoverStealthScalar(wrongViewKey, payment.ephemeralPubkey, payment.destination),
      "a view key the wallet can't reproduce loses the funds"
    );
  });

  it("the random meta-address generator is gone", () => {
    assert.notProperty(stealth, "generateMetaAddress");
  });

  it("the derivation tag is pinned", () => {
    assert.equal(VIEW_KEY_DST, "zcrypt/stealth-view-key/v1");
  });

  it("derived view keys stay in range across many wallets", () => {
    for (let i = 0; i < 32; i++) {
      const wallet = Keypair.generate();
      const meta = deriveMetaAddress(seedFor(wallet));
      assert.isTrue(meta.viewPriv > 0n, "a zero scalar would put viewPub at the identity and break ECDH");
      assert.lengthOf(meta.viewPub, 32);
    }
  });
});

describe("stealth wallets derived per note", () => {
  it("rebuilds a note's stealth wallet from the wallet alone", () => {
    const wallet = Keypair.generate();
    const original = deriveOwnStealthPayment(seedFor(wallet), deriveMetaAddress(seedFor(wallet)), 7);

    const seed = seedFor(wallet);
    const restored = deriveOwnStealthPayment(seed, deriveMetaAddress(seed), 7);

    assert.equal(restored.destination.toBase58(), original.destination.toBase58());
    assert.deepEqual(restored.ephemeralPubkey, original.ephemeralPubkey);
  });

  it("gives every note its own address", () => {
    const seed = seedFor(Keypair.generate());
    const meta = deriveMetaAddress(seed);
    const addresses = new Set(Array.from({ length: 16 }, (_, index) => deriveOwnStealthPayment(seed, meta, index).destination.toBase58()));
    assert.equal(addresses.size, 16);
  });

  it("signs for a rebuilt wallet with nothing stored", () => {
    // The scalar has to produce signatures Solana accepts for the address.
    const seed = seedFor(Keypair.generate());
    const wallet = ownStealthWallet(seed, deriveMetaAddress(seed), 3);
    const message = Buffer.from("a transaction message");
    const signature = signWithScalar(wallet.scalar, Buffer.from(wallet.destination.toBytes()), message);
    assert.isTrue(nacl.sign.detached.verify(message, signature, wallet.destination.toBytes()));
  });

  it("another wallet can't recover it", () => {
    const seed = seedFor(Keypair.generate());
    const payment = deriveOwnStealthPayment(seed, deriveMetaAddress(seed), 0);
    const stranger = deriveMetaAddress(seedFor(Keypair.generate()));
    assert.isNull(tryRecoverStealthScalar(stranger, payment.ephemeralPubkey, payment.destination));
  });

  it("different wallets get different addresses for the same note index", () => {
    const a = seedFor(Keypair.generate());
    const b = seedFor(Keypair.generate());
    assert.notEqual(
      deriveOwnStealthPayment(a, deriveMetaAddress(a), 0).destination.toBase58(),
      deriveOwnStealthPayment(b, deriveMetaAddress(b), 0).destination.toBase58()
    );
  });

  it("refuses an index that isn't a u32", () => {
    const seed = seedFor(Keypair.generate());
    const meta = deriveMetaAddress(seed);
    for (const index of [-1, 1.5, 2 ** 32]) assert.throws(() => deriveOwnStealthPayment(seed, meta, index));
  });

  it("the one-time key tag is pinned", () => {
    // Changing it moves every future derivation away from wallets that already hold funds.
    assert.equal(STEALTH_EPHEMERAL_DST, "zcrypt/stealth-ephemeral/v1");
  });
});

// Exits encrypt the payout address in the browser, which has no Node X25519.
describe("payout address envelope", () => {
  it("encrypts without Node's X25519, and the federation's Node code still decrypts it", () => {
    const federation = genX25519Keypair();
    const address = Buffer.from("utest1qyhcx2ezm8wlnpkzr3v4f7d2mz0ktjxy9q3u5w8e6s0r7c4g2h5j9v3n8p6l4a2");
    const envelope = encryptComplianceEnvelope(rawX25519Pubkey(federation.publicKey), address);
    assert.deepEqual(decryptComplianceEnvelope(federation.privateKey, envelope), address);
  });

  it("uses a fresh one-time key for every envelope", () => {
    const federationRaw = rawX25519Pubkey(genX25519Keypair().publicKey);
    const a = encryptComplianceEnvelope(federationRaw, Buffer.from("same address"));
    const b = encryptComplianceEnvelope(federationRaw, Buffer.from("same address"));
    assert.notDeepEqual(a.ephemeralPubkey, b.ephemeralPubkey);
    assert.notDeepEqual(a.ciphertext, b.ciphertext);
  });

  it("refuses a federation key that isn't 32 raw bytes", () => {
    assert.throws(() => encryptComplianceEnvelope(Buffer.alloc(31), Buffer.from("address")));
  });
});
