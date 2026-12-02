// The client's copy of an asset's Merkle tree (`ClientAssetTree`), which every proof is built against.

import { assert } from "chai";
import { randomBytes, randomInt } from "crypto";
import { ClientAssetTree } from "../scripts/join_split";
import { POOL_TREE_LEVELS, poseidon2 } from "../scripts/sol_pool";

/// Every level rebuilt from the leaves: the root and each leaf's path.
async function rebuilt(leaves: bigint[]): Promise<{ root: bigint; path: (index: number) => bigint[] }> {
  const zeros = [0n];
  for (let i = 1; i <= POOL_TREE_LEVELS; i++) zeros.push(await poseidon2(zeros[i - 1], zeros[i - 1]));
  const layers: bigint[][] = [leaves];
  for (let level = 0; level < POOL_TREE_LEVELS; level++) {
    const cur = layers[level];
    const next: bigint[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(await poseidon2(cur[i], i + 1 < cur.length ? cur[i + 1] : zeros[level]));
    layers.push(next);
  }
  return {
    root: layers[POOL_TREE_LEVELS][0] ?? zeros[POOL_TREE_LEVELS],
    path: (index) =>
      layers.slice(0, POOL_TREE_LEVELS).map((layer, level) => {
        const sibling = (index >> level) ^ 1;
        return sibling < layer.length ? layer[sibling] : zeros[level];
      }),
  };
}

const leaf = () => BigInt("0x" + Buffer.from([0, ...randomBytes(31)]).toString("hex"));

describe("client asset tree", () => {
  it("matches a full rebuild after every batch, however the leaves are split", async () => {
    const tree = new ClientAssetTree();
    const all: bigint[] = [];
    for (const size of [1, 1, 3, 2, 7, 1, 5, 4, 9]) {
      const batch = Array.from({ length: size }, leaf);
      const indices = await tree.insertMany(batch);
      assert.deepEqual(indices, batch.map((_, i) => all.length + i));
      all.push(...batch);

      const expected = await rebuilt(all);
      assert.equal(await tree.root(), expected.root, `root after ${all.length} leaves`);
      for (const index of [0, all.length - 1, randomInt(all.length)]) {
        assert.deepEqual(await tree.path(index), expected.path(index), `path of leaf ${index} of ${all.length}`);
      }
    }
  });

  it("gives the same tree one leaf at a time as in one batch", async () => {
    const leaves = Array.from({ length: 13 }, leaf);
    const single = new ClientAssetTree();
    for (const l of leaves) await single.insert(l);
    const batched = new ClientAssetTree();
    await batched.insertMany(leaves);
    assert.equal(await single.root(), await batched.root());
  });

  it("has the empty tree's root before anything is inserted, and an empty batch changes nothing", async () => {
    const tree = new ClientAssetTree();
    const empty = (await rebuilt([])).root;
    assert.equal(await tree.root(), empty);
    assert.deepEqual(await tree.insertMany([]), []);
    assert.equal(await tree.root(), empty);
  });

  it("syncs a large asset in linear time", async function () {
    this.timeout(120_000);
    const leaves = Array.from({ length: 20_000 }, leaf);
    const tree = new ClientAssetTree();
    const started = Date.now();
    for (let at = 0; at < leaves.length; at += 2_000) await tree.insertMany(leaves.slice(at, at + 2_000));
    const seconds = (Date.now() - started) / 1000;
    console.log(`      20,000 leaves in ${seconds.toFixed(1)} s`);
    // Each node is hashed about once (~2n) plus a path per page.
    assert.isBelow(seconds, 60);
  });
});
