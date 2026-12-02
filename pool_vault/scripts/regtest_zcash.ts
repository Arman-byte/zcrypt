import { Payment, UnspentOutput, ZalletClient } from "../federation/zallet";

const AUTH = { user: "zebra", password: "zebra" };

export const REGTEST_ENDPOINTS = {
  zebra: "http://127.0.0.1:29232",
  zallet: "http://127.0.0.1:50232",
  userZallet: "http://127.0.0.1:50233",
};

/// Consensus: a coinbase output can be spent 100 blocks after it is mined.
const COINBASE_MATURITY = 100;
/// The most coins one `z_shieldcoinbase` call takes.
const COINS_PER_SHIELD = 100;
const MAX_COINBASE_COINS = 2_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class RegtestZcash {
  /// Zebra speaks the same JSON-RPC, so the Zallet client's `call` serves it too.
  readonly node = new ZalletClient(REGTEST_ENDPOINTS.zebra, AUTH);
  /// Z3's Zallet: the federation's accounts and the miner.
  readonly federationWallet = new ZalletClient(REGTEST_ENDPOINTS.zallet, AUTH);
  /// The user's own wallet.
  readonly userWallet = new ZalletClient(REGTEST_ENDPOINTS.userZallet, AUTH);
  private minerAddress?: string;
  /// Diversifier indices for new addresses.
  private nextDiversifier = Date.now();

  height(): Promise<number> {
    return this.node.call<number>("getblockcount", []);
  }

  async mine(blocks: number, toAddress?: string): Promise<number> {
    await this.waitForBroadcasts();
    const target = (await this.height()) + blocks;
    for (let attempt = 0; ; attempt++) {
      const remaining = target - (await this.height());
      if (remaining <= 0) break;
      try {
        await this.node.call(toAddress ? "generatetoaddress" : "generate", toAddress ? [remaining, toAddress] : [remaining]);
      } catch (err) {
        if (attempt >= 15) throw err;
        await sleep(2_000);
      }
    }
    await this.waitForWallets(target);
    return target;
  }

  private async waitForBroadcasts(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let building = false;
      const unmined = new Set<string>();
      for (const wallet of [this.federationWallet, this.userWallet]) {
        const operationIds = await wallet.call<string[]>("z_listoperationids", []);
        if (operationIds.length > 0) {
          const statuses = await wallet.call<{ status: string }[]>("z_getoperationstatus", [operationIds]);
          if (statuses.some(({ status }) => status === "queued" || status === "executing")) building = true;
        }
        const transactions = await wallet.call<{ txid: string; mined_height: number | null; expired_unmined: boolean }[]>("z_listtransactions", []);
        for (const tx of transactions) if (tx.mined_height === null && !tx.expired_unmined) unmined.add(tx.txid);
      }
      const mempool = unmined.size > 0 ? new Set(await this.node.call<string[]>("getrawmempool", [])) : new Set<string>();
      if ((!building && [...unmined].every((txid) => mempool.has(txid))) || Date.now() > deadline) return;
      await sleep(250);
    }
  }

  /// Waits until both wallets have fully scanned the chain to `height` and see the node at that height.
  async waitForWallets(height: number, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (const wallet of [this.federationWallet, this.userWallet]) {
      for (;;) {
        const status = await wallet.call<{ fully_synced_height?: number; node_tip?: { height?: number } }>("getwalletstatus", []);
        if ((status.fully_synced_height ?? -1) >= height && (status.node_tip?.height ?? -1) >= height) break;
        if (Date.now() > deadline) throw new Error(`a wallet didn't scan to height ${height} within ${timeoutMs} ms`);
        await sleep(250);
      }
    }
  }

  /// The wallet's account named `name`, created if missing.
  async account(wallet: ZalletClient, name: string): Promise<string> {
    const accounts = await wallet.call<{ name?: string; account_uuid: string }[]>("z_listaccounts", []);
    const existing = accounts.find((account) => account.name === name);
    if (existing) return existing.account_uuid;
    const { account_uuid } = await wallet.call<{ account_uuid: string }>("z_getnewaccount", [name]);
    await this.mine(1);
    return account_uuid;
  }

  /// A new shielded address for the account, with only an Orchard receiver (which Ironwood reuses).
  async newAddress(wallet: ZalletClient, accountUuid: string): Promise<string> {
    const { address } = await wallet.call<{ address: string }>("z_getaddressforaccount", [
      accountUuid,
      ["orchard"],
      this.nextDiversifier++,
    ]);
    return address;
  }

  async fundFromCoinbase(payments: { address: string; minZat: bigint; memoText?: string }[]): Promise<void> {
    const { miner } = await this.node.call<{ miner: number }>("getblocksubsidy", []);
    // Counted at half the current subsidy, in case a halving falls inside the batch.
    const perCoinZat = BigInt(Math.round((miner * 1e8) / 2)) - 5_000n;
    if (perCoinZat <= 0n) {
      throw new Error(
        `the regtest block subsidy (${miner} ZEC) no longer covers even its own input fee; ` +
          "start a new chain with ./scripts/zcash_regtest.sh reset"
      );
    }
    const coins = payments.map(({ minZat }) => Number((minZat + 10_000n + perCoinZat - 1n) / perCoinZat));
    const total = coins.reduce((sum, count) => sum + count, 0);
    if (total > MAX_COINBASE_COINS) {
      throw new Error(
        `the regtest block subsidy (${miner} ZEC) would need ${total} coins to fund these payments, past the ` +
          `${MAX_COINBASE_COINS} this mines at once; start a new chain with ./scripts/zcash_regtest.sh reset`
      );
    }
    const minerAddress = await this.minerTransparentAddress();
    await this.mine(total, minerAddress);
    await this.mine(COINBASE_MATURITY);
    for (const [i, { address, memoText }] of payments.entries()) {
      for (let taken = 0; taken < coins[i]; taken += COINS_PER_SHIELD) {
        const params: unknown[] = [minerAddress, address, null, Math.min(COINS_PER_SHIELD, coins[i] - taken)];
        if (memoText !== undefined) params.push(Buffer.from(memoText, "utf8").toString("hex"));
        const { opid } = await this.federationWallet.call<{ opid: string }>("z_shieldcoinbase", params);
        await this.federationWallet.waitForOperation(opid, { pollMs: 500 });
        // Mined before the next shielding, which would otherwise pick the same coins.
        await this.mine(1);
      }
    }
  }

  /// Sends from `fromAddress` and returns the txid once Zallet has broadcast it.
  async send(wallet: ZalletClient, fromAddress: string, payments: Payment[]): Promise<string> {
    const [txid] = await wallet.waitForOperation(await wallet.sendMany(fromAddress, payments), { pollMs: 500 });
    return txid;
  }

  /// The account's unspent notes that arrived at `address`, mined or not.
  async notesAt(wallet: ZalletClient, accountUuid: string, address: string): Promise<UnspentOutput[]> {
    return (await wallet.listUnspent(0)).filter((note) => note.account_uuid === accountUuid && note.address === address);
  }

  /// What the account can spend right now, in zatoshis.
  async spendableZat(wallet: ZalletClient, accountUuid: string): Promise<bigint> {
    const balances = await wallet.call<{ accounts: { account_uuid: string; total?: { spendable?: { valueZat: number } } }[] }>(
      "z_getbalances",
      []
    );
    const account = balances.accounts.find((entry) => entry.account_uuid === accountUuid);
    return BigInt(account?.total?.spendable?.valueZat ?? 0);
  }

  private async minerTransparentAddress(): Promise<string> {
    if (!this.minerAddress) {
      const miner = await this.account(this.federationWallet, "miner");
      const { address } = await this.federationWallet.call<{ address: string }>("z_getaddressforaccount", [miner, ["p2pkh", "orchard"]]);
      const { p2pkh } = await this.federationWallet.listUnifiedReceivers(address);
      if (!p2pkh) throw new Error("the miner's unified address has no transparent receiver");
      this.minerAddress = p2pkh;
    }
    return this.minerAddress;
  }
}
