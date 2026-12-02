// The wallet's seed, and the keys the asset path derives from it.

import { assert } from "chai";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";

import { NOTE_SEED_MESSAGE, deriveNoteSeed, noteSeedFromKeypair } from "../scripts/note_derivation";
import { deriveNoteAddress } from "../scripts/join_split";
import * as solPool from "../scripts/sol_pool";

/// Signs the seed message the way a wallet would.
function walletSeed(keypair: Keypair): Buffer {
  const signature = nacl.sign.detached(Buffer.from(NOTE_SEED_MESSAGE), keypair.secretKey);
  return deriveNoteSeed(signature);
}

describe("the wallet's seed", () => {
  it("the same wallet always reproduces the same seed", () => {
    // Ed25519 signing is deterministic (RFC 8032), which is the entire basis for recovery.
    const wallet = Keypair.generate();
    assert.deepEqual(walletSeed(wallet), walletSeed(wallet));
  });

  it("different wallets derive different note addresses", async () => {
    const a = await deriveNoteAddress(walletSeed(Keypair.generate()));
    const b = await deriveNoteAddress(walletSeed(Keypair.generate()));
    assert.notEqual(a.address.notePubkey, b.address.notePubkey);
    assert.notDeepEqual(a.address.viewPubkey, b.address.viewPubkey);
  });

  it("the same seed always gives the same note address", async () => {
    const seed = walletSeed(Keypair.generate());
    const [a, b] = [await deriveNoteAddress(seed), await deriveNoteAddress(seed)];
    assert.equal(a.address.notePubkey, b.address.notePubkey);
    assert.deepEqual(a.address.viewPubkey, b.address.viewPubkey);
  });

  it("★ is pinned: the message, the seed's DST and the key DSTs haven't moved", async () => {
    // Changing any of them would make every wallet derive keys that open none of its existing notes.
    const seed = noteSeedFromKeypair(Keypair.fromSeed(Uint8Array.from(Array(32).fill(7))));
    assert.equal(seed.subarray(0, 16).toString("hex"), "97e2e9aaee7c1b7a179b907f2598ad25");
    const viewing = await deriveNoteAddress(seed);
    assert.equal(
      viewing.address.notePubkey.toString(16).padStart(64, "0"),
      "103bf1e317f7e11b660a53f9ab54f71b421b320a922342ca94b1f29097b4f50f"
    );
    assert.equal(
      Buffer.from(viewing.address.viewPubkey).toString("hex"),
      "cfeba664e283faec87f4a6057bb01ec9fbea32e1e4c3bb4ca271a87044349e0f"
    );
  });

  it("rejects a too-short signature", () => {
    assert.throws(() => deriveNoteSeed(new Uint8Array(8)), /too short/);
  });

  it("the seed message warns the user what signing it means", () => {
    assert.include(NOTE_SEED_MESSAGE, "WARNING");
    assert.include(NOTE_SEED_MESSAGE, "moves no funds");
  });

  it("noteSeedFromKeypair is the same derivation a wallet signature gives", () => {
    const wallet = Keypair.generate();
    assert.deepEqual(noteSeedFromKeypair(wallet), walletSeed(wallet));
  });

  it("the random note generator is gone", () => {
    // A random note is unrecoverable by construction.
    assert.notProperty(solPool, "generatePoolNote");
  });
});
