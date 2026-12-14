// Moves the program's two admin keys to a Squads v4 multisig with a timelock: the upgrade authority
// (which can replace the program) and the federation `authority` role (assets, limits, fees, vaults,
// operator, unpause). After this, every such change is a multisig proposal that waits out the timelock
// before anyone can execute it, so users have that long to see it coming and leave.
//
//   npx ts-node -T scripts/setup_multisig.ts create --members <pk,pk,...> --threshold 2 --timelock 172800 \
//       [--payer key.json] [--upgrade-authority key.json] [--authority key.json] [--creator member.json]
//   npx ts-node -T scripts/setup_multisig.ts approve --member member.json [--index N]
//   npx ts-node -T scripts/setup_multisig.ts execute --member member.json [--index N]
//   npx ts-node -T scripts/setup_multisig.ts status
//
// ANCHOR_PROVIDER_URL picks the cluster (default devnet). The multisig's address is kept in
// .multisig.json beside this script's working directory. Members can also approve in the Squads app.

import * as anchor from "@coral-xyz/anchor";
import * as multisig from "@sqds/multisig";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import type { Zcrypt } from "../target/types/zcrypt";

const BPF_LOADER_UPGRADEABLE_PROGRAM_ID = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const STATE_FILE = ".multisig.json";
const DEFAULT_RPC = "https://api.devnet.solana.com";
/// Under a day is too short for users to notice a change and leave; the default is two.
const MIN_TIMELOCK_SECS = 86_400;

interface MultisigState {
  cluster: string;
  programId: string;
  multisig: string;
  vault: string;
  timelockSecs: number;
  /// The accept_authority proposal's transaction index, once created.
  acceptIndex?: string;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function keypair(file: string | undefined): Keypair {
  const resolved = (file ?? path.join(os.homedir(), ".config", "solana", "id.json")).replace(/^~/, os.homedir());
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(resolved, "utf8"))));
}

function loadProgram(connection: Connection, wallet: Keypair): anchor.Program<Zcrypt> {
  const idl = JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "zcrypt.json"), "utf8"));
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(wallet), { commitment: "confirmed" });
  return new anchor.Program<Zcrypt>(idl, provider);
}

const federationConfigPda = (programId: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], programId)[0];

const programDataPda = (programId: PublicKey) =>
  PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_LOADER_UPGRADEABLE_PROGRAM_ID)[0];

/// The upgradeable loader's SetAuthority (instruction 4): current authority signs, the new one needn't.
function setUpgradeAuthority(programId: PublicKey, current: PublicKey, next: PublicKey): TransactionInstruction {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(4, 0);
  return new TransactionInstruction({
    programId: BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
    keys: [
      { pubkey: programDataPda(programId), isSigner: false, isWritable: true },
      { pubkey: current, isSigner: true, isWritable: false },
      { pubkey: next, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/// The upgrade authority a ProgramData account records, or null if the program is immutable.
async function upgradeAuthority(connection: Connection, programId: PublicKey): Promise<PublicKey | null> {
  const info = await connection.getAccountInfo(programDataPda(programId));
  if (!info) throw new Error(`${programId.toBase58()} is not an upgradeable program on this cluster`);
  // ProgramData: u32 tag, u64 slot, Option<Pubkey>.
  return info.data[12] === 1 ? new PublicKey(info.data.subarray(13, 45)) : null;
}

function readState(): MultisigState {
  if (!existsSync(STATE_FILE)) throw new Error(`no ${STATE_FILE} here — run "create" first`);
  return JSON.parse(readFileSync(STATE_FILE, "utf8"));
}

async function create(connection: Connection, programId: PublicKey, args: string[]) {
  const members = (flag(args, "members") ?? "").split(",").filter(Boolean).map((key) => new PublicKey(key));
  const threshold = Number(flag(args, "threshold") ?? members.length);
  const timelockSecs = Number(flag(args, "timelock") ?? 2 * 86_400);
  if (members.length === 0) throw new Error("--members is required: the members' public keys, comma-separated");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > members.length) {
    throw new Error(`--threshold must be 1..${members.length}`);
  }
  if (!Number.isInteger(timelockSecs) || timelockSecs < MIN_TIMELOCK_SECS) {
    if (!args.includes("--allow-short-timelock")) throw new Error(`--timelock must be at least ${MIN_TIMELOCK_SECS} s`);
  }
  if (existsSync(STATE_FILE)) throw new Error(`${STATE_FILE} already exists: this directory set up a multisig before`);

  const payer = keypair(flag(args, "payer"));
  const upgradeKey = keypair(flag(args, "upgrade-authority") ?? flag(args, "payer"));
  const authorityKey = keypair(flag(args, "authority") ?? flag(args, "payer"));
  const program = loadProgram(connection, payer);
  const config = await program.account.solFederationConfig.fetch(federationConfigPda(programId));
  if (!config.authority.equals(authorityKey.publicKey)) {
    throw new Error(`--authority is ${authorityKey.publicKey.toBase58()}, but the program's authority is ${config.authority.toBase58()}`);
  }
  const currentUpgrade = await upgradeAuthority(connection, programId);
  if (!currentUpgrade?.equals(upgradeKey.publicKey)) {
    throw new Error(`--upgrade-authority is ${upgradeKey.publicKey.toBase58()}, but the program's is ${currentUpgrade?.toBase58() ?? "none"}`);
  }

  // 1. The multisig: no config authority, so only its own proposals (under the timelock) can change it.
  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [vault] = multisig.getVaultPda({ multisigPda, index: 0 });
  const programConfig = await multisig.accounts.ProgramConfig.fromAccountAddress(connection, multisig.getProgramConfigPda({})[0]);
  await landed(connection, multisig.rpc.multisigCreateV2({
    connection,
    treasury: programConfig.treasury,
    createKey,
    creator: payer,
    multisigPda,
    configAuthority: null,
    threshold,
    members: members.map((key) => ({ key, permissions: multisig.types.Permissions.all() })),
    timeLock: timelockSecs,
    rentCollector: null,
    sendOptions: { skipPreflight: false },
  }), "creating the multisig");
  await waitForAccount(connection, multisigPda);
  const state: MultisigState = {
    cluster: connection.rpcEndpoint,
    programId: programId.toBase58(),
    multisig: multisigPda.toBase58(),
    vault: vault.toBase58(),
    timelockSecs,
  };
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
  console.log(`multisig ${multisigPda.toBase58()}: ${threshold} of ${members.length}, ${timelockSecs} s timelock`);
  console.log(`its vault, the new admin: ${vault.toBase58()}`);

  // 2. The upgrade authority goes straight to the vault.
  await sendAndConfirmTransaction(connection, new Transaction().add(setUpgradeAuthority(programId, upgradeKey.publicKey, vault)), [
    payer,
    upgradeKey,
  ]);
  console.log(`upgrade authority → vault (was ${upgradeKey.publicKey.toBase58()})`);

  // 3. The federation authority: proposed now, taken when the multisig signs accept_authority.
  await program.methods
    .proposeAuthority(vault)
    .accountsPartial({ federationConfig: federationConfigPda(programId), authority: authorityKey.publicKey })
    .signers([authorityKey])
    .rpc();
  console.log("federation authority: vault proposed; it takes the role when the multisig executes accept_authority");

  const creatorFile = flag(args, "creator");
  if (creatorFile) {
    const creator = keypair(creatorFile);
    const index = await proposeAccept(connection, program, state, payer, creator);
    console.log(`proposal ${index} (accept_authority) created — members approve it, then execute it after the timelock`);
  } else {
    console.log("next: a member creates the accept_authority proposal (pass --creator member.json, or use the Squads app)");
  }
}

async function proposeAccept(
  connection: Connection,
  program: anchor.Program<Zcrypt>,
  state: MultisigState,
  payer: Keypair,
  creator: Keypair
): Promise<bigint> {
  const multisigPda = new PublicKey(state.multisig);
  const vault = new PublicKey(state.vault);
  const accept = await program.methods
    .acceptAuthority()
    .accountsPartial({ federationConfig: federationConfigPda(new PublicKey(state.programId)), newAuthority: vault })
    .instruction();
  const account = await multisig.accounts.Multisig.fromAccountAddress(connection, multisigPda);
  const index = BigInt(account.transactionIndex.toString()) + 1n;
  const { blockhash } = await connection.getLatestBlockhash();
  await landed(connection, multisig.rpc.vaultTransactionCreate({
    connection,
    feePayer: payer,
    multisigPda,
    transactionIndex: index,
    creator: creator.publicKey,
    vaultIndex: 0,
    ephemeralSigners: 0,
    transactionMessage: new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: [accept] }),
    signers: [creator],
  }), "creating the accept_authority transaction");
  await waitForAccount(connection, multisig.getTransactionPda({ multisigPda, index })[0]);
  await landed(connection, multisig.rpc.proposalCreate({ connection, feePayer: payer, creator, multisigPda, transactionIndex: index }), "creating the proposal");
  await waitForAccount(connection, multisig.getProposalPda({ multisigPda, transactionIndex: index })[0]);
  writeFileSync(STATE_FILE, JSON.stringify({ ...state, acceptIndex: index.toString() }, null, 2) + "\n");
  return index;
}

/// The Squads helpers return once a transaction is sent: wait for it, and fail if it failed.
async function landed(connection: Connection, sending: Promise<string>, what: string): Promise<string> {
  const signature = await sending;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const { value } = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (value.err) {
    const logs = (await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))?.meta?.logMessages;
    throw new Error(`${what} failed: ${JSON.stringify(value.err)}\n${(logs ?? []).join("\n")}`);
  }
  return signature;
}

async function waitForAccount(connection: Connection, address: PublicKey) {
  for (let i = 0; i < 30; i++) {
    if (await connection.getAccountInfo(address, "confirmed")) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`${address.toBase58()} never appeared`);
}

function indexOf(args: string[], state: MultisigState): bigint {
  const given = flag(args, "index") ?? state.acceptIndex;
  if (!given) throw new Error("--index is required: no accept_authority proposal is recorded");
  return BigInt(given);
}

async function status(connection: Connection, state: MultisigState) {
  const multisigPda = new PublicKey(state.multisig);
  const account = await multisig.accounts.Multisig.fromAccountAddress(connection, multisigPda);
  const programId = new PublicKey(state.programId);
  const config = await loadProgram(connection, Keypair.generate()).account.solFederationConfig.fetch(federationConfigPda(programId));
  console.log(`multisig ${state.multisig}: ${account.threshold} of ${account.members.length}, ${account.timeLock} s timelock`);
  console.log(`  upgrade authority: ${(await upgradeAuthority(connection, programId))?.toBase58() ?? "none (immutable)"}`);
  console.log(`  federation authority: ${config.authority.toBase58()}${config.authority.toBase58() === state.vault ? " (the vault)" : ""}`);
  if (!config.pendingAuthority.equals(PublicKey.default)) console.log(`  pending authority: ${config.pendingAuthority.toBase58()}`);
  if (state.acceptIndex) {
    const proposal = await multisig.accounts.Proposal.fromAccountAddress(
      connection,
      multisig.getProposalPda({ multisigPda, transactionIndex: BigInt(state.acceptIndex) })[0]
    );
    console.log(`  accept_authority proposal ${state.acceptIndex}: ${proposal.status.__kind}, ${proposal.approved.length} approval(s)`);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const connection = new Connection(process.env.ANCHOR_PROVIDER_URL ?? DEFAULT_RPC, "confirmed");
  const idl = JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "zcrypt.json"), "utf8"));
  const programId = new PublicKey(flag(args, "program-id") ?? idl.address);

  if (command === "create") return create(connection, programId, args);
  const state = readState();
  if (command === "status") return status(connection, state);
  const payer = keypair(flag(args, "payer"));
  const member = keypair(flag(args, "member"));
  const multisigPda = new PublicKey(state.multisig);
  if (command === "propose-accept") {
    const index = await proposeAccept(connection, loadProgram(connection, payer), state, payer, member);
    return console.log(`proposal ${index} (accept_authority) created`);
  }
  const transactionIndex = indexOf(args, state);
  if (command === "approve") {
    await landed(connection, multisig.rpc.proposalApprove({ connection, feePayer: payer, member, multisigPda, transactionIndex }), "approving");
    return console.log(`approved proposal ${transactionIndex} as ${member.publicKey.toBase58()}`);
  }
  if (command === "execute") {
    await landed(
      connection,
      multisig.rpc.vaultTransactionExecute({ connection, feePayer: payer, multisigPda, transactionIndex, member: member.publicKey, signers: [member] }),
      "executing"
    );
    return console.log(`executed proposal ${transactionIndex}`);
  }
  throw new Error(`unknown command ${command ?? ""}: create | propose-accept | approve | execute | status`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
