import { PublicKey } from "@solana/web3.js";
import { encodeVaultOpIntent } from "../federation/vault_netting";
import {
  BuiltNote,
  ClientAssetTree,
  JoinSplitProvingArtifacts,
  NoteViewingKey,
  buildNote,
  encryptNote,
} from "./join_split";
import { shieldedPayloadHash } from "./sol_pool";
import { encryptComplianceEnvelope } from "./stealth";
import { NOTE_TYPE_VALUE, RATE_SCALE, generateVaultOpProof, vaultOpExtDataHash } from "./vault_op";

export type VaultDirection = "allocate" | "redeem";

/// What `Relayer.vaultOp` and the relayer server's `/v1/vault-op` accept.
export interface VaultOpRequestBody {
  vaultId: number;
  inType: number;
  outType: number;
  root: number[];
  nullifiers: number[][];
  commitments: number[][];
  notes: number[][];
  amountDigest: number[];
  proofA: number[];
  proofB: number[];
  proofC: number[];
  ephemeralPubkey: number[];
  iv: number[];
  ciphertext: number[];
  tag: number[];
}

/// A fresh field element for a key, a blinding or the digest's salt.
function randomScalar(random: (n: number) => Uint8Array): bigint {
  const bytes = random(32);
  bytes[0] = 0; // inside BN254's scalar field
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

/// Proves one conversion and returns the request, with the sums it moved.
export async function buildVaultOpRequest(options: {
  vaultId: number;
  direction: VaultDirection;
  /// One or two notes of the input type, with where each sits.
  inputs: { note: BuiltNote; leafIndex: number }[];
  tree: ClientAssetTree;
  rate: bigint;
  split?: bigint;
  viewing: NoteViewingKey;
  compliancePublicKey: Uint8Array;
  /// The operator: the only key the program takes vault operations from.
  signer: PublicKey;
  artifacts?: JoinSplitProvingArtifacts;
  random?: (n: number) => Uint8Array;
}): Promise<{ request: VaultOpRequestBody; sumIn: bigint; sumOut: bigint }> {
  // Web Crypto: this also runs in the app's worker, where there is no `require`.
  const random = options.random ?? ((n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)));
  const vault = BigInt(options.vaultId);
  const [inType, outType] = options.direction === "allocate" ? [NOTE_TYPE_VALUE, vault] : [vault, NOTE_TYPE_VALUE];
  if (options.inputs.length < 1 || options.inputs.length > 2) throw new Error("a vault operation spends one or two notes");

  const inputs = [...options.inputs];
  if (inputs.length === 1) {
    // The other slot: empty, fresh key and blinding, proving no membership.
    const empty = await buildNote({ amount: 0n, privateKey: randomScalar(random), blinding: randomScalar(random) }, inType);
    inputs.push({ note: empty, leafIndex: 0 });
  }

  const sumIn = inputs.reduce((a, i) => a + i.note.amount, 0n);
  const sumOut = (sumIn * options.rate) / RATE_SCALE;
  // The second output is the rest of a split, or worth nothing — every operation has two.
  const kept = options.split ?? sumOut;
  if (kept < 0n || kept > sumOut) throw new Error(`can't split ${kept} out of ${sumOut}`);
  const first = await encryptNote(options.viewing.address, kept, options.viewing.privateKey, outType);
  const second = await encryptNote(options.viewing.address, sumOut - kept, options.viewing.privateKey, outType);
  const noteCiphertexts = [first.ciphertext, second.ciphertext];

  const salt = randomScalar(random);
  const intent = encryptComplianceEnvelope(
    Buffer.from(options.compliancePublicKey),
    encodeVaultOpIntent({ sumIn, sumOut, salt })
  );
  const ext = await vaultOpExtDataHash(options.vaultId, options.signer, shieldedPayloadHash(intent), noteCiphertexts);
  const proof = await generateVaultOpProof(
    [
      { note: { ...inputs[0].note, type: inType }, leafIndex: inputs[0].leafIndex },
      { note: { ...inputs[1].note, type: inType }, leafIndex: inputs[1].leafIndex },
    ],
    [
      { ...first.note, type: outType },
      { ...second.note, type: outType },
    ],
    options.tree,
    { inType, outType, rate: options.rate, extDataHash: ext, digestSalt: salt, artifacts: options.artifacts }
  );

  return {
    request: {
      vaultId: options.vaultId,
      inType: Number(inType),
      outType: Number(outType),
      root: proof.root,
      nullifiers: proof.nullifiers,
      commitments: proof.commitments,
      notes: noteCiphertexts.map((n) => [...n]),
      amountDigest: proof.amountDigest,
      proofA: proof.proofA,
      proofB: proof.proofB,
      proofC: proof.proofC,
      ephemeralPubkey: [...intent.ephemeralPubkey],
      iv: [...intent.iv],
      ciphertext: [...intent.ciphertext],
      tag: [...intent.tag],
    },
    sumIn,
    sumOut,
  };
}
