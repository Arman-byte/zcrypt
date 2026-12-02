import { assert } from "chai";
import { createHash } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import bs58 from "bs58";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  AssetLeafIndexer,
  EVENT_IX_TAG,
  JOIN_SPLIT_OUTPUTS_DISCRIMINATOR,
  LeafIndexerError,
  MAX_PAGE_BYTES,
  NOTE_CIPHERTEXT_LEN,
} from "../federation/leaf_indexer";
import { createLeafIndexerServer } from "../federation/leaf_indexer_server";
import { ClientAssetTree, syncAssetTree } from "../scripts/join_split";
import type { AddressInfo } from "net";

const PROGRAM_ID = new PublicKey("11111111111111111111111111111112");
const ASSET = 40;
const TREE_DISCRIMINATOR = createHash("sha256").update("account:PoolAssetTree").digest().subarray(0, 8);

/// One operation's two leaves, as the program publishes them.
interface Op {
  assetId: number;
  firstLeafIndex: number;
  byte: number;
}

function eventData({ assetId, firstLeafIndex, byte }: Op): Buffer {
  const index = Buffer.alloc(4);
  index.writeUInt32LE(firstLeafIndex);
  return Buffer.concat([
    EVENT_IX_TAG,
    JOIN_SPLIT_OUTPUTS_DISCRIMINATOR,
    Buffer.from([assetId]),
    index,
    Buffer.alloc(32, byte + 0x80),
    Buffer.alloc(32, byte + 0x81),
    Buffer.alloc(32, byte),
    Buffer.alloc(32, byte + 1),
    Buffer.alloc(NOTE_CIPHERTEXT_LEN, byte + 0x40),
    Buffer.alloc(NOTE_CIPHERTEXT_LEN, byte + 0x41),
  ]);
}

interface FakeTx {
  signature: string;
  ops: Op[];
  finalized: boolean;
  failed?: boolean;
  /// The event comes from another program: a forgery the indexer must ignore.
  fromProgram?: PublicKey;
  /// Listed by `getSignaturesForAddress` but not yet served by `getTransaction`.
  unserved?: boolean;
}

/// Signatures are unique across chains, as real ones are.
let signatures = 0;

const treeKey = (assetId: number) =>
  PublicKey.findProgramAddressSync([Buffer.from("spl_pool_asset_tree"), Buffer.from([assetId])], PROGRAM_ID)[0];

/// A chain of transactions, oldest first, behind the three `Connection` calls the indexer makes.
function fakeChain() {
  const txs: FakeTx[] = [];
  const nextIndex = new Map<number, number>();
  const calls = { scans: 0, getTransaction: 0 };

  const add = (ops: Op[], options: Partial<FakeTx> = {}) => {
    const tx: FakeTx = {
      signature: `sig${signatures++}`,
      ops,
      finalized: true,
      ...options,
    };
    for (const op of ops) {
      if (!options.failed) nextIndex.set(op.assetId, Math.max(nextIndex.get(op.assetId) ?? 0, op.firstLeafIndex + 2));
    }
    txs.push(tx);
    return tx;
  };

  const connection = {
    getProgramAccounts: async () => {
      calls.scans++;
      return [...nextIndex.entries()].map(([assetId, next]) => {
        const data = Buffer.alloc(8 + 1 + 4);
        TREE_DISCRIMINATOR.copy(data, 0);
        data[8] = assetId;
        data.writeUInt32LE(next, 9);
        return { pubkey: treeKey(assetId), account: { data } };
      });
    },
    getSignaturesForAddress: async (address: PublicKey, options: { until?: string; before?: string; limit?: number }) => {
      assert.isTrue(address.equals(PROGRAM_ID), "the indexer follows the program, not a tree");
      const newestFirst = [...txs].reverse();
      const out = [];
      let started = options.before === undefined;
      for (const tx of newestFirst) {
        if (tx.signature === options.until) break;
        if (!started) {
          started = tx.signature === options.before;
          continue;
        }
        out.push({
          signature: tx.signature,
          err: tx.failed ? { InstructionError: [0, "Custom"] } : null,
          confirmationStatus: tx.finalized ? "finalized" : "confirmed",
        });
        if (out.length === (options.limit ?? 1000)) break;
      }
      return out;
    },
    getTransaction: async (signature: string) => {
      calls.getTransaction++;
      const tx = txs.find((candidate) => candidate.signature === signature);
      if (!tx || tx.unserved) return null;
      const keys = [Keypair.generate().publicKey, tx.fromProgram ?? PROGRAM_ID];
      return {
        meta: {
          err: tx.failed ? { InstructionError: [0, "Custom"] } : null,
          loadedAddresses: { writable: [], readonly: [] },
          innerInstructions: [
            {
              index: 0,
              instructions: tx.ops.map((op) => ({ programIdIndex: 1, accounts: [0], data: bs58.encode(eventData(op)) })),
            },
          ],
        },
        transaction: { message: { getAccountKeys: () => ({ get: (i: number) => keys[i] }) } },
      };
    },
  };
  return { txs, add, nextIndex, calls, connection: connection as any };
}

/// Operations putting `count` leaves (count/2 operations) into an asset, from `byte` up.
function ops(assetId: number, count: number, from = 0, byte = 0x10): Op[] {
  return Array.from({ length: count / 2 }, (_, i) => ({ assetId, firstLeafIndex: from + 2 * i, byte: byte + 2 * i }));
}

const indexerOver = (chain: ReturnType<typeof fakeChain>, options: { maxPageSize?: number; storeDir?: string } = {}) =>
  new AssetLeafIndexer(chain.connection, PROGRAM_ID, { refreshIntervalMs: 0, ...options });

describe("asset leaf indexer", () => {
  it("rebuilds an asset in insertion order from the events, whatever order they're listed in", async () => {
    const chain = fakeChain();
    for (const op of ops(ASSET, 6)) chain.add([op]);
    const page = await indexerOver(chain).assetLeaves(ASSET);
    assert.equal(page.total, 6);
    assert.deepEqual(
      page.leaves.map((leaf) => [leaf.index, leaf.leaf.slice(0, 2)]),
      [
        [0, "10"],
        [1, "11"],
        [2, "12"],
        [3, "13"],
        [4, "14"],
        [5, "15"],
      ]
    );
  });

  it("serves each leaf with its encrypted note and its paired input's nullifier — the spent-note marker", async () => {
    const chain = fakeChain();
    chain.add([{ assetId: ASSET, firstLeafIndex: 0, byte: 0x10 }]);
    const [first, second] = (await indexerOver(chain).assetLeaves(ASSET)).leaves;
    assert.equal(first.note, "50".repeat(NOTE_CIPHERTEXT_LEN));
    assert.equal(first.nullifier, "90".repeat(32), "input 0's nullifier rides with output 0");
    assert.equal(second.nullifier, "91".repeat(32), "and input 1's with output 1");
  });

  it("separates assets, including two in one transaction", async () => {
    const chain = fakeChain();
    chain.add([...ops(40, 2), ...ops(41, 2, 0, 0x30)]);
    chain.add(ops(41, 2, 2, 0x40));
    const indexer = indexerOver(chain);
    assert.equal((await indexer.assetLeaves(40)).total, 2);
    assert.equal((await indexer.assetLeaves(41)).total, 4);
    assert.deepEqual(await indexer.assets(), [
      { assetId: 40, total: 2 },
      { assetId: 41, total: 4 },
    ]);
  });

  it("ignores events from other programs and from failed transactions", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    chain.add([{ assetId: ASSET, firstLeafIndex: 2, byte: 0x66 }], { fromProgram: Keypair.generate().publicKey });
    chain.add([{ assetId: ASSET, firstLeafIndex: 2, byte: 0x77 }], { failed: true });
    chain.add([{ assetId: ASSET, firstLeafIndex: 2, byte: 0x20 }]);
    const page = await indexerOver(chain).assetLeaves(ASSET);
    assert.equal(page.total, 4);
    assert.equal(page.leaves[2].leaf, "20".repeat(32), "the real leaf 2, not a forged or failed one");
  });

  it("serves a correct prefix rather than a wrong tree when a leaf is missing", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    chain.add(ops(ASSET, 2, 4));
    const page = await indexerOver(chain).assetLeaves(ASSET);
    assert.equal(page.total, 2, "the gap at index 2 stops the tree at what is certain");
  });

  it("waits for a transaction it can't fetch yet instead of skipping it", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    const late = chain.add(ops(ASSET, 2, 2, 0x20), { unserved: true });
    chain.add(ops(ASSET, 2, 4, 0x30));
    const indexer = indexerOver(chain);
    assert.equal((await indexer.assetLeaves(ASSET)).total, 2);
    late.unserved = false;
    assert.equal((await indexer.assetLeaves(ASSET)).total, 6);
  });

  it("pages from an append cursor without renumbering", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 6));
    const indexer = indexerOver(chain, { maxPageSize: 2 });
    const first = await indexer.assetLeaves(ASSET, 0);
    const second = await indexer.assetLeaves(ASSET, 2);
    assert.deepEqual(first.leaves.map((leaf) => leaf.index), [0, 1]);
    assert.deepEqual(second.leaves.map((leaf) => leaf.index), [2, 3]);
    assert.equal(second.total, 6);
  });

  it("rejects an unknown asset and malformed parameters", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    const indexer = indexerOver(chain);
    for (const [assetId, fromIndex, status] of [
      [99, 0, 404],
      [256, 0, 400],
      [-1, 0, 400],
      [ASSET, -1, 400],
      [ASSET, 1.5, 400],
    ] as const) {
      await indexer.assetLeaves(assetId, fromIndex).then(
        () => assert.fail(`asset ${assetId} from ${fromIndex} should be refused`),
        (err) => {
          assert.instanceOf(err, LeafIndexerError);
          assert.equal((err as LeafIndexerError).status, status);
        }
      );
    }
  });

  it("collapses concurrent refreshes onto one scan", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    const indexer = indexerOver(chain);
    await Promise.all([indexer.refresh(), indexer.refresh(), indexer.refresh()]);
    assert.equal(chain.calls.scans, 1);
  });

  it("★ a tree synced through the indexer matches one built directly", async () => {
    const chain = fakeChain();
    for (const op of ops(ASSET, 4)) chain.add([op]);
    const direct = new ClientAssetTree();
    for (const byte of [0x10, 0x11, 0x12, 0x13]) await direct.insert(BigInt(`0x${byte.toString(16).repeat(32)}`));
    const synced = await syncAssetTree(indexerOver(chain), ASSET);
    assert.equal(await synced.tree.root(), await direct.root());
    assert.equal(synced.spent.size, 4, "every input's nullifier is in the spent set it builds");
  });

  it("syncs the tail incrementally when leaves arrive later", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    const indexer = indexerOver(chain);
    assert.equal((await indexer.assetLeaves(ASSET)).total, 2);
    chain.add(ops(ASSET, 2, 2, 0x20));
    const tail = await indexer.assetLeaves(ASSET, 2);
    assert.deepEqual(tail.leaves.map((leaf) => leaf.index), [2, 3]);
    assert.equal(tail.total, 4);
  });

  it("serves confirmed leaves at once, and drops them if a fork does", async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    const pending = chain.add(ops(ASSET, 2, 2, 0x20), { finalized: false });
    const indexer = indexerOver(chain);
    assert.equal((await indexer.assetLeaves(ASSET)).total, 4, "a client doesn't wait out finality");
    chain.txs.splice(chain.txs.indexOf(pending), 1);
    chain.add(ops(ASSET, 2, 2, 0x30), { finalized: false });
    const page = await indexer.assetLeaves(ASSET);
    assert.equal(page.total, 4);
    assert.equal(page.leaves[2].leaf, "30".repeat(32), "the leaf that won, not the one the fork dropped");
  });

  describe("kept on disk", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "leaf-index-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("restarts from what it kept, reading only what is new", async () => {
      const chain = fakeChain();
      for (const op of ops(ASSET, 6)) chain.add([op]);
      await indexerOver(chain, { storeDir: dir }).assetLeaves(ASSET);
      const fetched = chain.calls.getTransaction;

      chain.add(ops(ASSET, 2, 6, 0x40));
      const page = await indexerOver(chain, { storeDir: dir }).assetLeaves(ASSET);
      assert.equal(page.total, 8);
      assert.equal(chain.calls.getTransaction - fetched, 1, "only the new transaction is read");
      assert.equal(page.leaves[1].nullifier, "91".repeat(32), "kept leaves come back whole");
    });

    it("writes only finalized leaves", async () => {
      const chain = fakeChain();
      chain.add(ops(ASSET, 2));
      const pending = chain.add(ops(ASSET, 2, 2, 0x20), { finalized: false });
      await indexerOver(chain, { storeDir: dir }).assetLeaves(ASSET);

      // The unfinalized one never lands; something else takes its place.
      chain.txs.splice(chain.txs.indexOf(pending), 1);
      chain.add(ops(ASSET, 2, 2, 0x30));
      const page = await indexerOver(chain, { storeDir: dir }).assetLeaves(ASSET);
      assert.equal(page.total, 4);
      assert.equal(page.leaves[2].leaf, "30".repeat(32));
    });

    it("throws away what it kept when the chain has fewer leaves (a reset local stack)", async () => {
      const chain = fakeChain();
      chain.add(ops(ASSET, 4));
      await indexerOver(chain, { storeDir: dir }).assetLeaves(ASSET);

      const fresh = fakeChain();
      fresh.add(ops(ASSET, 2, 0, 0x60));
      const page = await indexerOver(fresh, { storeDir: dir }).assetLeaves(ASSET);
      assert.equal(page.total, 2);
      assert.equal(page.leaves[0].leaf, "60".repeat(32));
    });
  });

  it("refuses to build a tree from out-of-order leaves", async () => {
    const source = {
      assetLeaves: async () => ({
        total: 2,
        leaves: [
          { index: 1, leaf: "22".repeat(32), note: "00".repeat(NOTE_CIPHERTEXT_LEN), nullifier: "01".repeat(32) },
          { index: 0, leaf: "11".repeat(32), note: "00".repeat(NOTE_CIPHERTEXT_LEN), nullifier: "02".repeat(32) },
        ],
      }),
    };
    await syncAssetTree(source, ASSET).then(
      () => assert.fail("an out-of-order page must not become a tree"),
      (err) => assert.match(String(err), /missing leaf 0/)
    );
  });
});

describe("leaf indexer server", () => {
  const listen = async () => {
    const chain = fakeChain();
    chain.add(ops(ASSET, 2));
    const server = createLeafIndexerServer(indexerOver(chain), {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  };

  it("serves a whole asset", async () => {
    const server = await listen();
    try {
      const body = (await (await fetch(`${server.url}/v1/asset-leaves?asset=${ASSET}`)).json()) as any;
      assert.equal(body.total, 2);
      assert.deepEqual(body.leaves.map((leaf: any) => leaf.index), [0, 1]);
    } finally {
      await server.close();
    }
  });

  it("refuses per-note lookups instead of quietly serving the asset", async () => {
    const server = await listen();
    try {
      for (const param of ["leaf", "commitment", "nullifier", "nullifierHash", "index", "note"]) {
        const response = await fetch(`${server.url}/v1/asset-leaves?asset=${ASSET}&${param}=abc`);
        assert.equal(response.status, 400, `${param} must be rejected`);
        assert.include(((await response.json()) as any).error, `never accepts '${param}'`);
      }
    } finally {
      await server.close();
    }
  });

  it("lists assets and 404s an unknown one, and the tier routes are gone", async () => {
    const server = await listen();
    try {
      assert.deepEqual(((await (await fetch(`${server.url}/v1/assets`)).json()) as any).assets, [{ assetId: ASSET, total: 2 }]);
      assert.equal((await fetch(`${server.url}/v1/asset-leaves?asset=99`)).status, 404);
      assert.equal((await fetch(`${server.url}/v1/asset-leaves`)).status, 400);
      assert.equal((await fetch(`${server.url}/v1/tiers`)).status, 404);
      assert.equal((await fetch(`${server.url}/v1/leaves?tier=4`)).status, 404);
    } finally {
      await server.close();
    }
  });

  it("is read-only", async () => {
    const server = await listen();
    try {
      assert.equal((await fetch(`${server.url}/v1/asset-leaves?asset=${ASSET}`, { method: "POST" })).status, 405);
    } finally {
      await server.close();
    }
  });

  it("keeps a full page inside what the OHTTP gateway will carry", () => {
    const page = {
      assetId: 255,
      fromIndex: 1_000_000,
      total: 1_000_000,
      leaves: Array.from({ length: 2_000 }, (_leaf, offset) => ({
        index: 1_000_000 + offset,
        leaf: "f".repeat(64),
        note: "f".repeat(NOTE_CIPHERTEXT_LEN * 2),
        nullifier: "f".repeat(64),
      })),
    };
    assert.isBelow(JSON.stringify(page).length, MAX_PAGE_BYTES);
  });
});
