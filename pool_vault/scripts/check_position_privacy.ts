// Is a liquidity position actually unlinkable to its owner?

import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { existsSync, readFileSync } from "fs";
import * as path from "path";

const RPC = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
const USER_KEY = path.join(__dirname, "..", ".playground", "keys", "user.json");

function ownWallet(argument: string | undefined): PublicKey | null {
  if (argument) return new PublicKey(argument);
  if (!existsSync(USER_KEY)) return null;
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(USER_KEY, "utf8")))).publicKey;
}

async function main(): Promise<void> {
  const walletArg = process.argv[2];
  if (!walletArg) {
    console.error("usage: check_position_privacy.ts <stealth wallet address> [your own wallet address]");
    process.exit(1);
  }
  const stealth = new PublicKey(walletArg);
  const owner = ownWallet(process.argv[3]);
  const connection = new Connection(RPC, "confirmed");

  console.log(`\nstealth wallet  ${stealth.toBase58()}`);
  console.log(`your wallet     ${owner ? owner.toBase58() : "(not given — pass it as the second argument)"}`);
  console.log(`rpc             ${RPC}\n`);

  const { value: tokens } = await connection.getParsedTokenAccountsByOwner(stealth, {
    programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  });
  const nfts = tokens.filter(({ account }) => {
    const amount = account.data.parsed?.info?.tokenAmount;
    return amount?.amount === "1" && amount?.decimals === 0;
  });
  console.log(`PUBLIC — anyone can see this, and that is expected:`);
  console.log(`  ${nfts.length} position NFT(s) held by this address`);
  for (const { account } of nfts) console.log(`    mint ${account.data.parsed.info.mint}`);
  for (const { account } of tokens.filter((t) => !nfts.includes(t))) {
    const info = account.data.parsed.info;
    console.log(`  holds ${info.tokenAmount.uiAmountString} of mint ${info.mint}`);
  }

  const signatures = await connection.getSignaturesForAddress(stealth, { limit: 1000 }, "confirmed");
  console.log(`\nHISTORY — ${signatures.length} transaction(s) this RPC still holds for the address`);
  if (signatures.length === 0) {
    console.log("  Nothing to inspect. On a test validator this usually means the ledger was pruned;");
    console.log("  it is NOT evidence that the position is private. Re-run against an RPC with history.");
  }

  let appearances = 0;
  let inspected = 0;
  let funding: { signature: string; signers: string[]; recipients: number } | null = null;

  for (const { signature } of signatures) {
    const transaction = await connection.getTransaction(signature, {
      maxSupportedTransactionVersion: 0,
      commitment: "confirmed",
    });
    if (!transaction) continue;
    inspected += 1;
    const keys = transaction.transaction.message
      .getAccountKeys({ accountKeysFromLookups: transaction.meta?.loadedAddresses })
      .keySegments()
      .flat()
      .map((key) => key.toBase58());
    if (owner && keys.includes(owner.toBase58())) {
      appearances += 1;
      console.log(`  ⚠ YOUR WALLET APPEARS in ${signature}`);
    }
    // The oldest transaction an address is in is the one that funded it.
    const signer = keys[0];
    funding = {
      signature,
      signers: [signer],
      // Distinct addresses whose SOL or token balance went up: the batch's size.
      recipients: countCredited(transaction),
    };
  }

  if (funding) {
    console.log(`\nFUNDED BY — ${funding.signature}`);
    console.log(`  signed by ${funding.signers[0]} (the federation, not you)`);
    console.log(`  credited ${funding.recipients} address(es) in that one transaction — the crowd this payment hid in`);
    if (funding.recipients <= 1) {
      console.log("  ⚠ a settlement that paid only this address is a batch of one: nothing to hide among.");
    }
  }

  console.log(`\nCHECKED ${inspected} transaction(s).`);
  if (!owner) {
    console.log("No wallet to test against — pass yours as the second argument for the answer that matters.");
  } else if (appearances === 0 && inspected > 0) {
    console.log(`Your wallet ${owner.toBase58()} appears in NONE of them.`);
    console.log("On chain, nothing connects this position to it.");
  } else if (appearances > 0) {
    console.log(`⚠ Your wallet appears in ${appearances} of them. This position IS linkable to you on chain.`);
  }
  console.log("\nWhat this does NOT check:");
  console.log("  · the RPC. Asking one provider about your wallet and your stealth wallets in the same session");
  console.log("    links them off chain, whatever the chain says (the app's Trust page says so too).");
  console.log("  · timing. A withdrawal and a position opened seconds apart, with nothing else happening,");
  console.log("    narrows the crowd however clean the transactions are.");
  console.log("  · amounts. A distinctive size is a fingerprint the chain does not need names to follow.\n");
}

/// Addresses whose SOL or token balance rose in this transaction.
function countCredited(transaction: NonNullable<Awaited<ReturnType<Connection["getTransaction"]>>>): number {
  const credited = new Set<number>();
  const pre = transaction.meta?.preBalances ?? [];
  const post = transaction.meta?.postBalances ?? [];
  post.forEach((after, index) => {
    if (after > (pre[index] ?? 0)) credited.add(index);
  });
  const preTokens = transaction.meta?.preTokenBalances ?? [];
  for (const after of transaction.meta?.postTokenBalances ?? []) {
    const before = preTokens.find((balance) => balance.accountIndex === after.accountIndex);
    if (BigInt(after.uiTokenAmount.amount) > BigInt(before?.uiTokenAmount.amount ?? "0")) credited.add(after.accountIndex);
  }
  return credited.size;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
