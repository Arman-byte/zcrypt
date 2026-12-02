import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import BN from "bn.js";
import DLMM, { StrategyType, autoFillYByStrategy } from "@meteora-ag/dlmm";

export async function loadMeteoraMarket(connection: Connection, address: PublicKey): Promise<DLMM> {
  return DLMM.create(connection, address);
}

/// Swaps exactly `amount` base units of `inputMint` for the pair's other token.
export async function meteoraSwap(
  pool: DLMM,
  owner: PublicKey,
  inputMint: PublicKey,
  amount: bigint,
  slippageBps = 100
): Promise<Transaction> {
  await pool.refetchStates();
  const swapForY = inputMint.equals(pool.tokenX.publicKey);
  const inAmount = new BN(amount.toString());
  const quote = pool.swapQuote(inAmount, swapForY, new BN(slippageBps), await pool.getBinArrayForSwap(swapForY));
  return pool.swap({
    inToken: inputMint,
    outToken: swapForY ? pool.tokenY.publicKey : pool.tokenX.publicKey,
    inAmount,
    minOutAmount: quote.minOutAmount,
    lbPair: pool.pubkey,
    user: owner,
    binArraysPubkey: quote.binArraysPubkey,
  });
}

export async function openMeteoraPosition(
  pool: DLMM,
  owner: PublicKey,
  options: {
    maxX: bigint;
    maxY: bigint;
    binsEachSide: number;
    bounds?: { lower: number; upper: number };
    strategy?: StrategyType;
  }
): Promise<{ position: Keypair; transaction: Transaction }> {
  await pool.refetchStates();
  const strategyType = options.strategy ?? StrategyType.Spot;
  const activeBin = await pool.getActiveBin();
  const minBinId = options.bounds ? pool.getBinIdFromPrice(options.bounds.lower, true) : activeBin.binId - options.binsEachSide;
  const maxBinId = options.bounds ? pool.getBinIdFromPrice(options.bounds.upper, false) : activeBin.binId + options.binsEachSide;
  if (minBinId >= maxBinId) throw new Error("the minimum price must be below the maximum");
  const yFor = (x: BN) =>
    autoFillYByStrategy(
      activeBin.binId,
      pool.lbPair.binStep,
      x,
      activeBin.xAmount,
      activeBin.yAmount,
      minBinId,
      maxBinId,
      strategyType
    );

  const maxY = new BN(options.maxY.toString());
  let totalXAmount = new BN(options.maxX.toString());
  let totalYAmount = yFor(totalXAmount);
  if (totalYAmount.gt(maxY)) {
    totalXAmount = totalXAmount.mul(maxY).div(totalYAmount);
    totalYAmount = yFor(totalXAmount);
  }
  if (totalXAmount.isZero() && totalYAmount.isZero()) throw new Error("the wallet can't fund a position in this range");

  const position = Keypair.generate();
  const transaction = await pool.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: position.publicKey,
    user: owner,
    totalXAmount,
    totalYAmount,
    strategy: { minBinId, maxBinId, strategyType },
  });
  return { position, transaction };
}

/// Swap fees the position has earned and not yet claimed, per token.
export async function meteoraUnclaimedFees(pool: DLMM, positionAddress: PublicKey): Promise<{ x: bigint; y: bigint }> {
  await pool.refetchStates();
  const { positionData } = await pool.getPosition(positionAddress);
  return { x: BigInt(positionData.feeX.toString()), y: BigInt(positionData.feeY.toString()) };
}

/// Withdraws all liquidity, claims what's owed and closes the position, returning its rent.
export async function closeMeteoraPosition(pool: DLMM, owner: PublicKey, positionAddress: PublicKey): Promise<Transaction[]> {
  const { positionData } = await pool.getPosition(positionAddress);
  return pool.removeLiquidity({
    user: owner,
    position: positionAddress,
    fromBinId: positionData.lowerBinId,
    toBinId: positionData.upperBinId,
    bps: new BN(10_000),
    shouldClaimAndClose: true,
  });
}
