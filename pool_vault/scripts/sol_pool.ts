import { createHash } from "crypto";
import { buildPoseidon } from "circomlibjs";
import { BN, utils } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";

export { POOL_ROOT_HISTORY_SIZE, POOL_TREE_LEVELS } from "./pool_constants";

const BPF_LOADER_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

export function programDataPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_LOADER_UPGRADEABLE)[0];
}

export function tierLimits(maxOutstanding: bigint, maxOutflowPerWindow: bigint, windowSeconds: number) {
  return {
    maxOutstanding: new BN(maxOutstanding.toString()),
    maxOutflowPerWindow: new BN(maxOutflowPerWindow.toString()),
    windowSeconds: new BN(windowSeconds),
  };
}

/// No practical cap or limit, for tests and demos that aren't about limits.
export const UNCAPPED_TIER_LIMITS = tierLimits(18_446_744_073_709_551_615n, 18_446_744_073_709_551_615n, 86_400);

let poseidonInstance: any = null;
async function getPoseidon() {
  if (!poseidonInstance) poseidonInstance = await buildPoseidon();
  return poseidonInstance;
}

export async function poseidon2(a: bigint, b: bigint): Promise<bigint> {
  const poseidon = await getPoseidon();
  return poseidon.F.toObject(poseidon([a, b]));
}
export async function poseidon1(a: bigint): Promise<bigint> {
  const poseidon = await getPoseidon();
  return poseidon.F.toObject(poseidon([a]));
}

/// Every asset the program has, read from chain rather than configured.
export async function poolAssetIds(connection: Connection, programId: PublicKey): Promise<number[]> {
  const discriminator = createHash("sha256").update("account:SplPoolAsset").digest().subarray(0, 8);
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(discriminator) } }],
    dataSlice: { offset: 0, length: 9 },
  });
  return accounts
    .map(({ account }) => account.data[8])
    .sort((a, b) => a - b);
}

export interface ShieldedPayload {
  ephemeralPubkey: Buffer;
  iv: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

export function shieldedPayloadHash(payload: ShieldedPayload): Buffer {
  return createHash("sha256")
    .update(payload.ephemeralPubkey)
    .update(payload.iv)
    .update(payload.ciphertext)
    .update(payload.tag)
    .digest();
}

export async function sendWithLookupTable(
  connection: import("@solana/web3.js").Connection,
  payer: import("@solana/web3.js").Keypair,
  instructions: import("@solana/web3.js").TransactionInstruction[],
  lookupAddresses: PublicKey[]
): Promise<string> {
  const web3 = require("@solana/web3.js") as typeof import("@solana/web3.js");
  const [createIx, table] = web3.AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey,
    payer: payer.publicKey,
    // The program only accepts a slot already in the SlotHashes sysvar.
    recentSlot: await connection.getSlot("finalized"),
  });
  const extendIx = web3.AddressLookupTableProgram.extendLookupTable({
    payer: payer.publicKey,
    authority: payer.publicKey,
    lookupTable: table,
    addresses: lookupAddresses,
  });
  await web3.sendAndConfirmTransaction(connection, new web3.Transaction().add(createIx, extendIx), [payer]);

  // Entries added to a lookup table only become usable in a later slot.
  const extendedAt = await connection.getSlot();
  while ((await connection.getSlot()) <= extendedAt) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const lookupTable = (await connection.getAddressLookupTable(table)).value;
  if (!lookupTable) throw new Error(`lookup table ${table.toBase58()} not found`);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const message = new web3.TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message([lookupTable]);
  const transaction = new web3.VersionedTransaction(message);
  transaction.sign([payer]);
  const signature = await connection.sendTransaction(transaction);
  const confirmation = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (confirmation.value.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(confirmation.value.err)}`);
  return signature;
}
