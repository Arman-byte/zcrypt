// Does your Zcash wallet do the two things a deposit needs?

import { createHash } from "crypto";
import { encodeAssetDepositMemo } from "../federation/memo";
import { paymentRequestUri, zecDecimal } from "../app/src/pool/zip321";

/// A stand-in note address.
function standInNoteAddress(address: string): { notePubkey: Buffer; viewPubkey: Buffer } {
  const notePubkey = createHash("sha256").update(`wallet-memo-check:note:${address}`).digest();
  // Clear the top two bits, so the value is comfortably inside the field — as a real note key always is.
  notePubkey[0] &= 0x3f;
  const viewPubkey = createHash("sha256").update(`wallet-memo-check:view:${address}`).digest();
  return { notePubkey, viewPubkey };
}

function main(): void {
  const address = process.argv[2];
  const amountZec = process.argv[3] ?? "0.0001";
  if (!address) {
    console.error("usage: wallet_memo_check.ts <a shielded address of your own> [amount ZEC]");
    console.error("  e.g. a unified address from the wallet you want to test, on whichever network it is on");
    process.exit(1);
  }
  if (address.startsWith("t")) {
    console.error("that is a transparent address: it can't carry a memo at all, which is the whole point here");
    process.exit(1);
  }
  if (!/^[a-z0-9]+$/.test(address)) {
    console.error("a Zcash unified or shielded address is lower-case letters and digits only");
    process.exit(1);
  }

  const amountZat = BigInt(Math.round(Number(amountZec) * 1e8));
  if (!(amountZat > 0n)) {
    console.error(`"${amountZec}" isn't a positive amount of ZEC`);
    process.exit(1);
  }

  // Asset 40, as the playground numbers its ZEC asset.
  const memo = encodeAssetDepositMemo({ assetId: 40, ...standInNoteAddress(address), refundAddress: address });
  const uri = paymentRequestUri({ address, amountZat, memoText: memo });

  console.log("\nPay this to yourself, from the wallet you want to test.\n");
  console.log(`  to      ${address}`);
  console.log(`  amount  ${zecDecimal(amountZat)} ZEC`);
  console.log(`  memo    ${memo}`);
  console.log(`\n  (the memo is ${Buffer.byteLength(memo)} bytes of the 512 a Zcash memo holds)`);
  console.log(`\nZIP 321 payment request — open or scan it to test whether the wallet reads one:\n\n${uri}\n`);

  printQr(uri);

  console.log("When it arrives, check the received memo against the line above:");
  console.log("  · no memo at all        → this wallet cannot deposit, full stop");
  console.log("  · memo cut short        → its memo field is too small for a refund address");
  console.log("  · memo differs by a byte→ it re-encoded the text; a deposit would be set aside");
  console.log("  · scanning ignored it   → the wallet doesn't read ZIP 321 memos; typing one by hand still works\n");
}

function printQr(uri: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const qrcode = require(require.resolve("qrcode", { paths: [`${__dirname}/../app/node_modules`] }));
    qrcode.toString(uri, { type: "terminal", small: true }, (err: unknown, art: string) => {
      if (!err) console.log(art);
    });
  } catch {
    console.log("(install the app's dependencies for a scannable QR here: cd app && npm install)\n");
  }
}

main();
