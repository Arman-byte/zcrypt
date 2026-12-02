import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { NearRouteInfo } from "@repo/federation/near_route";
import { AssetDepositProof, PoolAsset, poolDepositAssetInstruction } from "./asset_deposit";

const ZEC_DECIMALS = 8;

export function nearShieldTransaction(options: {
  programId: PublicKey;
  asset: PoolAsset;
  wallet: PublicKey;
  size: bigint;
  proof: AssetDepositProof;
  near: NearRouteInfo;
  table: AddressLookupTableAccount;
  blockhash: string;
}): VersionedTransaction {
  const { programId, asset, wallet, size, proof, near, table, blockhash } = options;
  if (near.lookupTable !== table.key.toBase58()) throw new Error("that isn't the relayer's lookup table");
  const payer = new PublicKey(near.payer);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }),
    createTransferCheckedInstruction(
      getAssociatedTokenAddressSync(asset.mint, wallet, true),
      asset.mint,
      new PublicKey(near.feeAccount),
      wallet,
      BigInt(near.shieldFeeZat),
      ZEC_DECIMALS
    ),
    poolDepositAssetInstruction({ programId, depositor: wallet, asset, amount: size, proof, payer }),
  ];
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message([table]);
  return new VersionedTransaction(message);
}

export function shieldSizeFor(held: bigint, near: NearRouteInfo): bigint | null {
  const afterFee = held - BigInt(near.shieldFeeZat);
  const fitting = near.sizesZat.map(BigInt).filter((size) => size <= afterFee);
  return fitting.length > 0 ? fitting.reduce((a, b) => (a > b ? a : b)) : null;
}
