//! Sanctions screening and the geoblock.

import { assert } from "chai";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { SANCTIONED_ADDRESSES as list } from "../federation/sanctioned_addresses";
import { isSanctionedSolana, isSanctionedZcash, sanctionedInTransaction } from "../federation/sanctions";
import { DEFAULT_BLOCKED_COUNTRIES, blockedCountry, geoblockFromEnv } from "../federation/geoblock";
import { sanctionedFromSdn } from "../scripts/update_sanctions_list";

const LISTED = new PublicKey(list.solana[0]);

function transfer(payer: PublicKey): Buffer {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize());
}

describe("sanctions screening", () => {
  it("knows the listed Solana and Zcash addresses, and nothing else", () => {
    assert.isAbove(list.solana.length, 0);
    assert.isTrue(isSanctionedSolana(LISTED.toBase58()));
    assert.isFalse(isSanctionedSolana(Keypair.generate().publicKey.toBase58()));
    assert.isTrue(isSanctionedZcash(list.zcash[0]));
    assert.isFalse(isSanctionedZcash("u1notlisted"));
  });

  it("finds a listed signer in a transaction a page sends, and passes any other", () => {
    assert.equal(sanctionedInTransaction(transfer(LISTED)), LISTED.toBase58());
    assert.isNull(sanctionedInTransaction(transfer(Keypair.generate().publicKey)));
    assert.isNull(sanctionedInTransaction(Buffer.from("not a transaction")));
  });

  it("reads the addresses out of OFAC's SDN XML, Solana ones whatever token they're listed under", () => {
    const sol = Keypair.generate().publicKey.toBase58();
    const usdcOnSolana = Keypair.generate().publicKey.toBase58();
    const xml = `<?xml version="1.0"?><sdnList><publshInformation><Publish_Date>01/02/2027</Publish_Date></publshInformation>
      <sdnEntry><idList>
        <id><idType>Digital Currency Address - SOL</idType><idNumber>${sol}</idNumber></id>
        <id><idType>Digital Currency Address - USDC</idType><idNumber>${usdcOnSolana}</idNumber></id>
        <id><idType>Digital Currency Address - USDC</idType><idNumber>0xb6f5ec1a0a9cd1526536d3f0426c429529471f40</idNumber></id>
        <id><idType>Digital Currency Address - ZEC</idType><idNumber>t1g7wowvQ8gn2v8jrU1biyJ26sieNqNsBJy</idNumber></id>
        <id><idType>Passport</idType><idNumber>A1234567</idNumber></id>
      </idList></sdnEntry></sdnList>`;
    const parsed = sanctionedFromSdn(xml);
    assert.equal(parsed.published, "01/02/2027");
    assert.sameMembers(parsed.solana, [sol, usdcOnSolana]);
    assert.deepEqual(parsed.zcash, ["t1g7wowvQ8gn2v8jrU1biyJ26sieNqNsBJy"]);
  });
});

describe("the geoblock", () => {
  it("blocks OFAC's embargoed countries by default, and can be set or turned off", () => {
    assert.sameMembers([...geoblockFromEnv(undefined)], DEFAULT_BLOCKED_COUNTRIES);
    assert.sameMembers([...geoblockFromEnv("ir, kp")], ["IR", "KP"]);
    assert.equal(geoblockFromEnv("off").size, 0);
    assert.throws(() => geoblockFromEnv("IRN"), /two-letter/);
  });

  it("goes by Cloudflare's country header, letting through local, unknown and Tor requests", () => {
    const blocked = geoblockFromEnv(undefined);
    assert.isTrue(blockedCountry({ "cf-ipcountry": "IR" }, blocked));
    assert.isTrue(blockedCountry({ "cf-ipcountry": "kp" }, blocked));
    assert.isFalse(blockedCountry({ "cf-ipcountry": "US" }, blocked));
    assert.isFalse(blockedCountry({}, blocked), "no header: not through Cloudflare");
    assert.isFalse(blockedCountry({ "cf-ipcountry": "XX" }, blocked));
    assert.isFalse(blockedCountry({ "cf-ipcountry": "T1" }, blocked));
  });
});
