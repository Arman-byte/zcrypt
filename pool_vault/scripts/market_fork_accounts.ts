import { Connection, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { ORCA_WHIRLPOOL_PROGRAM_ID, PDAUtil, ParsableWhirlpool, PoolUtil } from "@orca-so/whirlpools-sdk";
import DLMM, { binIdToBinArrayIndex, deriveBinArray, deriveBinArrayBitmapExtension } from "@meteora-ag/dlmm";
import { MARKETS } from "./markets/addresses";

/// Arrays cloned on each side of the one holding the current price.
const ARRAYS_PER_SIDE = 3;

function orcaAccounts(infos: Awaited<ReturnType<Connection["getMultipleAccountsInfo"]>>, pools: PublicKey[]): PublicKey[] {
  return pools.flatMap((address, i) => {
    const pool = ParsableWhirlpool.parse(address, infos[i]);
    if (!pool) throw new Error(`${address.toBase58()} is not a whirlpool on the source cluster`);
    const keys = [
      address,
      pool.whirlpoolsConfig,
      pool.tokenMintA,
      pool.tokenMintB,
      pool.tokenVaultA,
      pool.tokenVaultB,
      PDAUtil.getOracle(ORCA_WHIRLPOOL_PROGRAM_ID, address).publicKey,
    ];
    for (const reward of pool.rewardInfos) {
      if (PoolUtil.isRewardInitialized(reward)) keys.push(reward.mint, reward.vault);
    }
    for (let offset = -ARRAYS_PER_SIDE; offset <= ARRAYS_PER_SIDE; offset++) {
      keys.push(
        PDAUtil.getTickArrayFromTickIndex(pool.tickCurrentIndex, pool.tickSpacing, address, ORCA_WHIRLPOOL_PROGRAM_ID, offset)
          .publicKey
      );
    }
    return keys;
  });
}

async function meteoraAccounts(connection: Connection, address: PublicKey): Promise<PublicKey[]> {
  const pool = await DLMM.create(connection, address);
  const programId = pool.program.programId;
  const { lbPair } = pool;
  const keys = [
    address,
    lbPair.tokenXMint,
    lbPair.tokenYMint,
    lbPair.reserveX,
    lbPair.reserveY,
    lbPair.oracle,
    deriveBinArrayBitmapExtension(address, programId)[0],
  ];
  for (const reward of lbPair.rewardInfos) {
    if (!reward.mint.equals(PublicKey.default)) keys.push(reward.mint, reward.vault);
  }
  const activeArray = binIdToBinArrayIndex(new BN(lbPair.activeId));
  for (let offset = -ARRAYS_PER_SIDE; offset <= ARRAYS_PER_SIDE; offset++) {
    keys.push(deriveBinArray(address, activeArray.add(new BN(offset)), programId)[0]);
  }
  return keys;
}

async function main(): Promise<void> {
  const connection = new Connection(process.env.MARKET_FORK_SOURCE_RPC ?? "https://api.mainnet-beta.solana.com", "confirmed");
  const orcaPools = [MARKETS.orca.solUsdc, MARKETS.orca.zecUsdc, MARKETS.orca.zecSol];
  const keys = [
    ...orcaAccounts(await connection.getMultipleAccountsInfo(orcaPools), orcaPools),
    ...(await meteoraAccounts(connection, MARKETS.meteora.zecSol)),
  ];
  console.log([...new Set(keys.map((key) => key.toBase58()))].join("\n"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
