// Everything the app does with the note seed, and everything expensive.

import { PublicKey } from "@solana/web3.js";
import { NOTE_SEED_MESSAGE, deriveNoteSeed } from "@repo/scripts/note_derivation";
import {
  StealthPurpose,
  deriveMetaAddress,
  deriveOwnStealthPayment,
  deriveStealthPaymentFor,
  signWithScalar,
  tryRecoverStealthScalar,
} from "@repo/scripts/stealth";
import { OpAction } from "@repo/federation/op_payload";
import {
  BuiltNote,
  ClientAssetTree,
  JoinSplitProvingArtifacts,
  NoteViewingKey,
  deriveNoteAddress,
  emptyNote,
  encryptNote,
  generateJoinSplitProof,
  joinSplitExtDataHash,
  noteNullifier,
  tryDecryptNote,
} from "@repo/scripts/join_split";
import { buildJoinSplitRequest } from "@repo/scripts/join_split_request";
import { VaultOpRequestBody, buildVaultOpRequest } from "@repo/scripts/vault_op_request";
import { JoinSplitPayload } from "@repo/federation/op_payload";

/// Derive the seed from the wallet's signature and keep it in this thread.
export interface OpenJob {
  kind: "open";
  signature: Uint8Array;
}

export interface OpenResult {
  kind: "open";
  /// The public half of the stealth meta-address, hex, for display only.
  metaAddress: { spendPub: string; viewPub: string };
}

/// Where a withdrawal of each of these notes would land.
export interface StealthJob {
  kind: "stealth";
  indices: number[];
  purpose?: StealthPurpose;
}

export interface StealthResult {
  kind: "stealth";
  wallets: { index: number; destination: string; ephemeralPubkeyHex: string }[];
}

/// The bytes the wallet signs, asked for before `open`.
export interface SeedMessageJob {
  kind: "seed-message";
}

export interface SeedMessageResult {
  kind: "seed-message";
  message: Uint8Array;
}

/// Forget the seed: the wallet disconnected, switched accounts, or the user asked.
export interface CloseJob {
  kind: "close";
}

export interface CloseResult {
  kind: "close";
}

/// Sign a transaction's message bytes with a stealth wallet's key.
export interface SignStealthJob {
  kind: "sign-stealth";
  /// The note whose stealth wallet this is, or the way in's number.
  index: number;
  purpose?: StealthPurpose;
  /// A compiled transaction message.
  message: Uint8Array;
}

export interface SignStealthResult {
  kind: "sign-stealth";
  signature: Uint8Array;
  destination: string;
}

/// Fetch the circuit now, so the first real proof doesn't wait for 6.8 MB.
export interface WarmJob {
  kind: "warm";
  circuit: { wasmUrl: string; zkeyUrl: string };
}

export interface WarmResult {
  kind: "warm";
}

/// A note of this wallet in an asset's tree, as the page may see it.
export interface OwnedAssetNote {
  leafIndex: number;
  /// Decimal string: a `bigint` should not have to survive a `postMessage`.
  amount: string;
  spent: boolean;
  /// 0 for value; a vault id for that vault's shares.
  type: number;
}

/// This wallet's note address — where someone else sends it a note.
export interface NoteAddressJob {
  kind: "note-address";
}

export interface NoteAddressResult {
  kind: "note-address";
  /// Both public halves, hex: the circuit's note pubkey and the X25519 viewing key.
  address: { notePubkey: string; viewPubkey: string };
}

/// Which of an asset's leaves are this wallet's, by trial decryption.
export interface AssetScanJob {
  kind: "asset-scan";
  /// The whole asset, in insertion order.
  leaves: string[];
  /// Each leaf's encrypted note, same order.
  notes: string[];
  /// Each leaf's paired input nullifier, hex, same order.
  nullifiers: string[];
  programId: string;
  /// Vault ids whose shares to look for beside value notes.
  vaultIds?: number[];
}

export interface AssetScanResult {
  kind: "asset-scan";
  notes: OwnedAssetNote[];
}

/// Prove a join-split: two notes in, two out.
export interface JoinSplitProveJob {
  kind: "join-split-prove";
  assetId: number;
  leaves: string[];
  notes: string[];
  /// Leaf indices of the notes to spend.
  spend: number[];
  /// What leaves the pool, decimal. The change is whatever is left.
  owed: string;
  /// What ARRIVES, decimal — a deposit, the same proof run the other way.
  depositing?: string;
  /// Who the payment output is addressed to, if anyone, and how much.
  payTo?: { notePubkey: string; viewPubkey: string };
  payAmount?: string;
  signer: string;
  fee: string;
  /// What a withdrawal's wallet is paid, decimal: committed in the proof.
  payoutAmount?: string;
  /// The intent, encrypted here to the federation's key.
  intent?: { action: number; recipient?: string; zcashAddress?: string };
  compliancePublicKey?: Uint8Array;
  artifacts?: JoinSplitProvingArtifacts;
  circuit?: { wasmUrl: string; zkeyUrl: string };
}

export interface JoinSplitProveResult {
  kind: "join-split-prove";
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  /// The two encrypted notes, hex, in output order.
  noteCiphertexts: string[];
  proofA: number[];
  proofB: number[];
  proofC: number[];
  /// The encrypted intent, present for a spend. A deposit has none.
  ephemeralPubkey?: number[];
  iv?: number[];
  ciphertext?: number[];
  tag?: number[];
  /// Where a withdrawal lands: this spend's own stealth wallet.
  destination?: string;
  /// Present for a spend: binds who settlement pays.
  payoutCommitment?: number[];
  ephemeralPubkeyHex?: string;
}

export interface VaultOpProveJob {
  kind: "vault-op-prove";
  leaves: string[];
  notes: string[];
  /// One or two leaf indices, all of the direction's input type.
  spend: number[];
  vaultId: number;
  direction: "allocate" | "redeem";
  rate: string;
  /// The first output's amount, in the output type, decimal; the second gets the rest.
  split?: string;
  /// The operator: the only key the program accepts vault operations from, and the one the proof binds.
  signer: string;
  compliancePublicKey: Uint8Array;
  artifacts?: JoinSplitProvingArtifacts;
  circuit?: { wasmUrl: string; zkeyUrl: string };
}

export interface VaultOpProveResult {
  kind: "vault-op-prove";
  /// The `/v1/vault-op` request body, whole.
  request: VaultOpRequestBody;
  /// What went in and what comes out, decimal — for the page to show.
  sumIn: string;
  sumOut: string;
}

export type Job =
  | CloseJob
  | SeedMessageJob
  | OpenJob
  | StealthJob
  | SignStealthJob
  | WarmJob
  | NoteAddressJob
  | AssetScanJob
  | JoinSplitProveJob
  | VaultOpProveJob;
export type JobResult =
  | CloseResult
  | NoteAddressResult
  | AssetScanResult
  | VaultOpProveResult
  | JoinSplitProveResult
  | SignStealthResult
  | SeedMessageResult
  | OpenResult
  | StealthResult
  | WarmResult;

/// The seed for this thread's session.
let seed: Buffer | null = null;



function requireSeed(): Buffer {
  if (!seed) throw new Error("no session: the wallet hasn't signed yet");
  return seed;
}

export async function perform(
  job: Job,
  fetchArtifacts: (circuit: { wasmUrl: string; zkeyUrl: string }) => Promise<JoinSplitProvingArtifacts>
): Promise<JobResult> {
  switch (job.kind) {
    case "close":
      // Zeroed before it is dropped: the buffer may outlive the reference.
      seed?.fill(0);
      seed = null;
      return { kind: "close" };
    case "seed-message":
      return { kind: "seed-message", message: new TextEncoder().encode(NOTE_SEED_MESSAGE) };
    case "open": {
      seed = deriveNoteSeed(job.signature);
      const meta = deriveMetaAddress(seed);
      return {
        kind: "open",
        metaAddress: { spendPub: meta.spendPub.toString("hex"), viewPub: meta.viewPub.toString("hex") },
      };
    }
    case "stealth": {
      const current = requireSeed();
      const meta = deriveMetaAddress(current);
      return {
        kind: "stealth",
        wallets: job.indices.map((index) => {
          const payment = deriveStealthPaymentFor(job.purpose ?? "withdrawal", current, meta, index);
          return {
            index,
            destination: payment.destination.toBase58(),
            ephemeralPubkeyHex: payment.ephemeralPubkey.toString("hex"),
          };
        }),
      };
    }
    case "sign-stealth": {
      const current = requireSeed();
      const meta = deriveMetaAddress(current);
      const payment = deriveStealthPaymentFor(job.purpose ?? "withdrawal", current, meta, job.index);
      const scalar = tryRecoverStealthScalar(meta, payment.ephemeralPubkey, payment.destination);
      if (scalar === null) throw new Error(`stealth wallet #${job.index} can't be derived from this wallet`);
      const signature = signWithScalar(scalar, Buffer.from(payment.destination.toBytes()), Buffer.from(job.message));
      return { kind: "sign-stealth", signature: new Uint8Array(signature), destination: payment.destination.toBase58() };
    }
    case "warm": {
      await fetchArtifacts(job.circuit);
      return { kind: "warm" };
    }
    case "note-address": {
      const viewing = await deriveNoteAddress(requireSeed());
      return {
        kind: "note-address",
        address: {
          notePubkey: viewing.address.notePubkey.toString(16).padStart(64, "0"),
          viewPubkey: viewing.address.viewPubkey.toString("hex"),
        },
      };
    }
    case "asset-scan": {
      const viewing = await deriveNoteAddress(requireSeed());
      const spent = new Set(job.nullifiers);
      const notes: OwnedAssetNote[] = [];
      const types = [0n, ...(job.vaultIds ?? []).map(BigInt)];
      for (let index = 0; index < job.leaves.length; index++) {
        const note = await openOwnNote(viewing, job.leaves, job.notes, index, types);
        if (!note) continue;
        notes.push({
          leafIndex: index,
          amount: note.amount.toString(),
          spent: spent.has((await noteNullifier(note, index)).toString(16).padStart(64, "0")),
          type: Number(note.type ?? 0n),
        });
      }
      return { kind: "asset-scan", notes };
    }
    case "vault-op-prove": {
      const viewing = await deriveNoteAddress(requireSeed());
      const artifacts = job.artifacts ?? (await fetchJoinSplitArtifacts(job.circuit ?? missingCircuit()));
      const inType = job.direction === "allocate" ? 0n : BigInt(job.vaultId);
      if (job.spend.length < 1 || job.spend.length > 2) throw new Error("a vault operation spends one or two notes");

      const inputs: { note: BuiltNote; leafIndex: number }[] = [];
      for (const leafIndex of job.spend) {
        const note = await openOwnNote(viewing, job.leaves, job.notes, leafIndex, [inType]);
        if (!note) throw new Error(`leaf ${leafIndex} is not a ${job.direction === "allocate" ? "value" : "share"} note of this wallet's`);
        inputs.push({ note, leafIndex });
      }

      const tree = new ClientAssetTree();
      await tree.insertMany(job.leaves.map((leaf) => BigInt(`0x${leaf}`)));

      const { request, sumIn, sumOut } = await buildVaultOpRequest({
        vaultId: job.vaultId,
        direction: job.direction,
        inputs,
        tree,
        rate: BigInt(job.rate),
        ...(job.split === undefined ? {} : { split: BigInt(job.split) }),
        viewing,
        compliancePublicKey: job.compliancePublicKey,
        signer: new PublicKey(job.signer),
        artifacts,
      });
      return { kind: "vault-op-prove", request, sumIn: sumIn.toString(), sumOut: sumOut.toString() };
    }
    case "join-split-prove": {
      const current = requireSeed();
      const viewing = await deriveNoteAddress(current);
      const artifacts = job.artifacts ?? (await fetchJoinSplitArtifacts(job.circuit ?? missingCircuit()));

      // The amounts come from the ciphertexts, here, rather than from the page.
      const inputs: { note: BuiltNote; leafIndex: number }[] = [];
      for (const leafIndex of job.spend) {
        const note = await openOwnNote(viewing, job.leaves, job.notes, leafIndex);
        if (!note) throw new Error(`leaf ${leafIndex} is not a note this wallet can spend`);
        inputs.push({ note, leafIndex });
      }

      const tree = new ClientAssetTree();
      await tree.insertMany(job.leaves.map((leaf) => BigInt(`0x${leaf}`)));

      const depositing = BigInt(job.depositing ?? "0");
      const owed = BigInt(job.owed);
      if (depositing > 0n && owed > 0n) {
        throw new Error("a join-split moves value one way: deposit or pay out, not both");
      }

      if (depositing > 0n) {
        if (inputs.length > 0) throw new Error("a deposit spends no notes");
        return depositRequest(viewing, tree, job, depositing, artifacts);
      }

      if (inputs.length === 0) throw new Error("a join-split either spends a note or deposits a value");
      if (!job.intent || !job.compliancePublicKey) {
        throw new Error("a spend needs an intent and the federation's key to encrypt it to");
      }

      const stealth =
        job.intent.action === OpAction.WithdrawToSolana
          ? deriveOwnStealthPayment(current, deriveMetaAddress(current), inputs[0].leafIndex)
          : null;
      const intent = stealth
        ? { ...job.intent, recipient: stealth.destination.toBase58() }
        : job.intent;

      const request = await buildJoinSplitRequest(
        { assetId: job.assetId, inputs, tree },
        {
          viewing,
          intent: intent as JoinSplitPayload,
          compliancePublicKey: job.compliancePublicKey,
          relayer: new PublicKey(job.signer),
          fee: BigInt(job.fee),
          owed,
          ...(job.payoutAmount === undefined ? {} : { payoutAmount: BigInt(job.payoutAmount) }),
          outputs: job.payTo
            ? {
                payTo: {
                  notePubkey: BigInt(`0x${job.payTo.notePubkey}`),
                  viewPubkey: Buffer.from(job.payTo.viewPubkey, "hex"),
                },
                payAmount: BigInt(job.payAmount ?? "0"),
              }
            : undefined,
          artifacts,
        }
      );

      return {
        kind: "join-split-prove",
        root: request.root,
        nullifiers: request.nullifiers,
        commitments: request.commitments,
        noteCiphertexts: request.notes.map((note) => Buffer.from(note).toString("hex")),
        proofA: request.proofA,
        proofB: request.proofB,
        proofC: request.proofC,
        ephemeralPubkey: request.ephemeralPubkey,
        iv: request.iv,
        ciphertext: request.ciphertext,
        tag: request.tag,
        payoutCommitment: request.payoutCommitment,
        ...(stealth
          ? {
              destination: stealth.destination.toBase58(),
              ephemeralPubkeyHex: stealth.ephemeralPubkey.toString("hex"),
            }
          : {}),
      };
    }
  }
}

/// A deposit's request: two empty inputs, the value arriving, no intent and no fee.
async function depositRequest(
  viewing: NoteViewingKey,
  tree: ClientAssetTree,
  job: JoinSplitProveJob,
  depositing: bigint,
  artifacts: JoinSplitProvingArtifacts
): Promise<JoinSplitProveResult> {
  const inputs: [{ note: BuiltNote; leafIndex: number }, { note: BuiltNote; leafIndex: number }] = [
    { note: await emptyNote(randomScalar(), randomScalar()), leafIndex: 0 },
    { note: await emptyNote(randomScalar(), randomScalar()), leafIndex: 0 },
  ];
  const payAmount = BigInt(job.payAmount ?? "0");
  const first = job.payTo
    ? await encryptNote(
        { notePubkey: BigInt(`0x${job.payTo.notePubkey}`), viewPubkey: Buffer.from(job.payTo.viewPubkey, "hex") },
        payAmount
      )
    : await encryptNote(viewing.address, 0n, viewing.privateKey);
  const second = await encryptNote(viewing.address, depositing - payAmount, viewing.privateKey);
  const notes = [first.ciphertext, second.ciphertext];

  const extDataHash = await joinSplitExtDataHash(
    job.assetId,
    new PublicKey(job.signer),
    0n,
    Buffer.alloc(32),
    notes
  );
  const proof = await generateJoinSplitProof(inputs, [first.note, second.note], tree, extDataHash, {
    depositing,
    artifacts,
  });
  return {
    kind: "join-split-prove",
    ...proof,
    noteCiphertexts: notes.map((note) => note.toString("hex")),
  };
}

/// Opens leaf `index` as one of this wallet's notes, or null.
async function openOwnNote(
  viewing: NoteViewingKey,
  leaves: string[],
  notes: string[],
  index: number,
  types: bigint[] = [0n]
): Promise<BuiltNote | null> {
  const leaf = leaves[index];
  const ciphertext = notes[index];
  if (leaf === undefined || ciphertext === undefined) return null;
  return tryDecryptNote(viewing, Buffer.from(ciphertext, "hex"), BigInt(`0x${leaf}`), types);
}

/// A fresh field element for an unused input slot's key and blinding.
function randomScalar(): bigint {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // Top byte cleared so the value is inside BN254's scalar field.
  bytes[0] = 0;
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

/// Every circuit this thread has fetched, by its two URLs.
const artifactCache = new Map<string, Promise<{ wasm: Uint8Array; zkey: Uint8Array }>>();

function fetchCircuit(circuit: { wasmUrl: string; zkeyUrl: string }): Promise<{ wasm: Uint8Array; zkey: Uint8Array }> {
  const key = `${circuit.wasmUrl}|${circuit.zkeyUrl}`;
  let entry = artifactCache.get(key);
  if (!entry) {
    entry = (async () => {
      const [wasm, zkey] = await Promise.all([fetchBytes(circuit.wasmUrl), fetchBytes(circuit.zkeyUrl)]);
      return { wasm, zkey };
    })().catch((err) => {
      artifactCache.delete(key);
      throw err;
    });
    artifactCache.set(key, entry);
  }
  return entry;
}

/// The join-split circuit, kept for the life of the thread.
export function fetchJoinSplitArtifacts(circuit: { wasmUrl: string; zkeyUrl: string }): Promise<JoinSplitProvingArtifacts> {
  return fetchCircuit(circuit);
}

function missingCircuit(): never {
  throw new Error("no proving circuit: pass artifacts or the URLs to fetch them from");
}

export function fetchProvingArtifacts(circuit: { wasmUrl: string; zkeyUrl: string }): Promise<JoinSplitProvingArtifacts> {
  return fetchCircuit(circuit);
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`can't load the proving circuit from ${url} (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}
