import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey, VersionedTransactionResponse } from "@solana/web3.js";
import { MINTS } from "./markets/addresses";

export interface DecodedTx {
  signature: string;
  time: number | null;
  signer: string;
  /// Top-level instructions, as "Program: Name", with any public arguments.
  steps: { program: string; name: string; args: Record<string, string> }[];
  /// The note commitments a pool deposit inserted, hex.
  commitments: string[];
  /// Net token movement per owner and token, in base units.
  moves: { owner: string; mint: string; delta: bigint }[];
  accounts: string[];
  failed: boolean;
}

const PROGRAM_NAMES: Record<string, string> = {
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "Token",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Token accounts",
  "11111111111111111111111111111111": "System",
  ComputeBudget111111111111111111111111111111: "Compute budget",
};

const PUBLIC_ARGS: Record<string, string[]> = {
  poolDepositAsset: ["amount", "fee"],
  netVaultWindow: ["netValue", "netShares"],
  vaultPull: ["amount"],
  vaultPush: ["amount"],
  vaultSwap: ["amount"],
  shieldedVaultOp: ["inType", "outType"],
};

export async function decodeTx(
  connection: Connection,
  program: anchor.Program<any>,
  signature: string
): Promise<DecodedTx | null> {
  const tx = (await connection.getTransaction(signature, {
    maxSupportedTransactionVersion: 0,
    commitment: "confirmed",
  })) as VersionedTransactionResponse | null;
  if (!tx) return null;
  const message = tx.transaction.message;
  const accounts = [
    ...message.staticAccountKeys.map((key) => key.toBase58()),
    ...(tx.meta?.loadedAddresses?.writable ?? []).map((key) => key.toBase58()),
    ...(tx.meta?.loadedAddresses?.readonly ?? []).map((key) => key.toBase58()),
  ];
  const programId = program.programId.toBase58();
  const coder = new anchor.BorshInstructionCoder(program.idl);

  const steps: DecodedTx["steps"] = [];
  const commitments: string[] = [];
  for (const ix of message.compiledInstructions) {
    const id = accounts[ix.programIdIndex];
    if (id === programId) {
      let decoded: ReturnType<typeof coder.decode> = null;
      try {
        decoded = coder.decode(Buffer.from(ix.data));
      } catch {
        decoded = null;
      }
      // The IDL names instructions and arguments in snake_case.
      const name = camel(decoded?.name ?? "unknown");
      const args: Record<string, string> = {};
      for (const key of PUBLIC_ARGS[name] ?? []) {
        const value = (decoded?.data as any)?.[key] ?? (decoded?.data as any)?.[snake(key)];
        if (value !== undefined) args[key] = value.toString();
      }
      if (name === "poolDepositAsset") {
        for (const c of ((decoded?.data as any)?.commitments ?? []) as number[][]) commitments.push(Buffer.from(c).toString("hex"));
      }
      steps.push({ program: "Pool", name, args });
    } else if (PROGRAM_NAMES[id] !== "Compute budget") {
      steps.push({ program: PROGRAM_NAMES[id] ?? short(id), name: "", args: {} });
    }
  }

  const balances = new Map<string, bigint>();
  const keyOf = (b: { owner?: string; mint: string }) => `${b.owner ?? "?"}|${b.mint}`;
  for (const b of tx.meta?.preTokenBalances ?? []) {
    balances.set(keyOf(b), (balances.get(keyOf(b)) ?? 0n) - BigInt(b.uiTokenAmount.amount));
  }
  for (const b of tx.meta?.postTokenBalances ?? []) {
    balances.set(keyOf(b), (balances.get(keyOf(b)) ?? 0n) + BigInt(b.uiTokenAmount.amount));
  }
  const moves = [...balances.entries()]
    .filter(([, delta]) => delta !== 0n)
    .map(([key, delta]) => {
      const [owner, mint] = key.split("|");
      return { owner, mint, delta };
    });

  return {
    signature,
    time: tx.blockTime ?? null,
    signer: accounts[0],
    steps,
    commitments,
    moves,
    accounts,
    failed: tx.meta?.err != null,
  };
}

export function amountKind(amount: bigint, sizes: bigint[], fee: bigint): "common" | "common+fee" | "odd" {
  const abs = amount < 0n ? -amount : amount;
  if (sizes.includes(abs)) return "common";
  if (sizes.some((size) => size + fee === abs)) return "common+fee";
  return "odd";
}

/// One public amount crossing a pool's boundary, in base units: positive in, negative out.
export interface PublicMove {
  asset: string;
  time: number | null;
  delta: bigint;
  signature: string;
}

export function crowdOf(mine: PublicMove, all: PublicMove[], windowSeconds: number): { sameAmount: number; nearby: number } {
  const others = all.filter(
    (m) => m.signature !== mine.signature && m.asset === mine.asset && m.delta > 0n === mine.delta > 0n
  );
  return {
    sameAmount: others.filter((m) => m.delta === mine.delta).length,
    nearby:
      mine.time === null ? 0 : others.filter((m) => m.time !== null && Math.abs(m.time - mine.time!) <= windowSeconds).length,
  };
}

/// Every signature that touches `address`, oldest first.
export async function historyOf(connection: Connection, address: PublicKey): Promise<string[]> {
  const all: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await connection.getSignaturesForAddress(address, { before, limit: 1000 }, "confirmed");
    all.push(...page.map((entry) => entry.signature));
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  return all.reverse();
}

export function tokenAmount(mint: string, units: bigint): string {
  const sign = units < 0n ? "−" : "+";
  const abs = units < 0n ? -units : units;
  if (mint === MINTS.zec.toBase58()) return `${sign}${(Number(abs) / 1e8).toFixed(8)} ZEC`;
  if (mint === MINTS.usdc.toBase58()) return `${sign}${(Number(abs) / 1e6).toFixed(2)} USDC`;
  if (mint === MINTS.wsol.toBase58()) return `${sign}${(Number(abs) / 1e9).toFixed(6)} SOL`;
  return `${sign}${abs} of ${short(mint)}`;
}

/// One line saying what the transaction did, in the terms an observer has.
export function summarize(tx: DecodedTx): string {
  const pool = tx.steps.filter((step) => step.program === "Pool").map((step) => step.name);
  const has = (name: string) => pool.includes(name);
  const orca = tx.steps.some((step) => step.program === "Orca");
  if (has("shieldedVaultOp")) {
    const step = tx.steps.find((s) => s.name === "shieldedVaultOp")!;
    const direction = step.args.inType === "0" ? "into" : "out of";
    return `a conversion ${direction} a private pool — amount hidden (a proof and ciphertext only)`;
  }
  if (has("netVaultWindow")) {
    const net = BigInt(tx.steps.find((s) => s.name === "netVaultWindow")!.args.netValue ?? "0");
    return net === 0n
      ? "a pool window closing with a net of 0 — nothing to move"
      : `a pool window closing: everyone's deposits minus withdrawals came to ${tokenAmount(MINTS.zec.toBase58(), net)}`;
  }
  if (has("sealVaultWindow")) return "a pool window being sealed (bookkeeping)";
  if (has("markLiquidityVault")) return "the pool being re-priced (bookkeeping)";
  if (has("vaultPull") || has("vaultPush") || has("vaultSwap") || has("vaultIncreaseLiquidity") || has("vaultDecreaseLiquidity"))
    return "the pool moving a window's net into or out of its Orca position" + (orca ? "" : " (pool side)");
  if (has("claimProtocolFees") || has("vaultCollectFees")) return "the pool collecting trading fees (and the protocol's share)";
  if (has("poolDepositAsset")) {
    const { amount, fee } = tx.steps.find((s) => s.name === "poolDepositAsset")!.args;
    const sent =
      amount !== undefined ? tx.moves.find((m) => m.delta === BigInt(amount) - BigInt(fee ?? 0)) : undefined;
    const shown = amount === undefined ? "?" : tokenAmount(sent?.mint ?? MINTS.zec.toBase58(), BigInt(amount)).slice(1);
    const feeText = fee !== undefined && BigInt(fee) > 0n ? `, a public fee of ${tokenAmount(sent?.mint ?? MINTS.zec.toBase58(), BigInt(fee)).slice(1)} included` : "";
    return `tokens shielded into the pool: ${shown} in the clear${feeText}, the note's owner hidden`;
  }
  if (has("shieldedJoinSplit") || has("joinSplit")) return "a private spend or transfer inside the pool — amounts hidden";
  if (has("settleJoinSplitBatch")) return "the federation's batch bookkeeping";
  if (pool.length > 0) return `pool instruction(s): ${pool.join(", ")}`;
  if (orca) return "a trade or position change on Orca";
  if (tx.steps.every((step) => step.program === "System")) return "a SOL transfer (funding)";
  return tx.steps.map((step) => step.program).join(", ") || "a transfer";
}

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const snake = (camel: string) => camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
export const short = (text: string, keep = 6) => (text.length > keep * 2 + 1 ? `${text.slice(0, keep)}…${text.slice(-4)}` : text);
