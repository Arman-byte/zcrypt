import { assert } from "chai";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Keypair, PublicKey } from "@solana/web3.js";

import { parseNetSteps, resolveNetSteps } from "../federation/net_steps";
import { splPoolAssetPda } from "../scripts/join_split";
import { MINTS } from "../scripts/markets/addresses";
import { VaultCover } from "../federation/vault_cover";

describe("net steps: VAULT_NET_STEP", () => {
  it("unset or empty names no asset, so the defaults apply", () => {
    assert.equal(parseNetSteps(undefined)?.size, 0);
    assert.equal(parseNetSteps(" ")?.size, 0);
  });

  it('"off" turns rounding off everywhere', () => {
    assert.isNull(parseNetSteps("off"));
    assert.isNull(parseNetSteps(" OFF "));
  });

  it("reads a step per asset, 0 meaning that asset's nets are exact", () => {
    const steps = parseNetSteps('{"40":"50000000","41":"0"}')!;
    assert.equal(steps.get(40), 50_000_000n);
    assert.equal(steps.get(41), 0n);
  });

  it("★ refuses a malformed setting rather than quietly publishing nets exact", () => {
    assert.throws(() => parseNetSteps("1 ZEC"), /JSON/);
    assert.throws(() => parseNetSteps('{"40":100000000}'), /whole number as a string/);
    assert.throws(() => parseNetSteps('{"zec":"100000000"}'), /not an asset id/);
    assert.throws(() => parseNetSteps('{"300":"1"}'), /not an asset id/);
    assert.throws(() => parseNetSteps('["40"]'), /JSON object/);
  });

  describe("defaults, by the asset's mint", () => {
    // A program that answers for three assets: ZEC, SOL (wrapped) and USDC.
    const programId = Keypair.generate().publicKey;
    const mints = new Map([
      [splPoolAssetPda(programId, 40).toBase58(), MINTS.zec],
      [splPoolAssetPda(programId, 41).toBase58(), MINTS.wsol],
      [splPoolAssetPda(programId, 42).toBase58(), MINTS.usdc],
    ]);
    const program = { programId, account: { splPoolAsset: { fetch: async (pda: PublicKey) => ({ mint: mints.get(pda.toBase58()) }) } } } as any;

    it("★ rounds ZEC vaults to 1 ZEC and SOL vaults to 10 SOL, leaving others exact", async () => {
      const steps = await resolveNetSteps(program, [40, 41, 42], undefined);
      assert.deepEqual([...steps], [
        [40, 100_000_000n],
        [41, 10_000_000_000n],
      ]);
    });

    it("lets the setting override or switch off a default per asset", async () => {
      const steps = await resolveNetSteps(program, [40, 41, 42], '{"41":"1000000000","40":"0","42":"5000000"}');
      assert.deepEqual([...steps], [
        [41, 1_000_000_000n],
        [42, 5_000_000n],
      ]);
      assert.equal((await resolveNetSteps(program, [40, 41], "off")).size, 0);
    });
  });
});

describe("net rounding: the carry across a restart", () => {
  const cover = (carryFile?: string) =>
    new VaultCover({
      program: { programId: PublicKey.default } as any,
      wallet: Keypair.fromSeed(new Uint8Array(32).fill(7)),
      operator: PublicKey.default,
      compliancePublicKey: new Uint8Array(32),
      leaves: {} as any,
      vaults: [
        { vaultId: 1, assetId: 40, step: 100n },
        { vaultId: 2, assetId: 40, step: 100n },
      ],
      carryFile,
    });

  it("★ a restarted relayer carries on from what it had carried", () => {
    const file = join(mkdtempSync(join(tmpdir(), "carry-")), "carry.json");
    const before = cover(file);
    before.settle(1, -30n, 0n); // took 30 out of the users' net; carries it
    before.settle(2, 45n, 0n);
    assert.equal(before.carried(1), 30n);
    assert.equal(before.carried(2), -45n);

    const after = cover(file);
    assert.equal(after.carried(1), 30n);
    assert.equal(after.carried(2), -45n);
  });

  it("without a file, a restart starts from nothing (the playground)", () => {
    const before = cover();
    before.settle(1, -30n, 0n);
    assert.equal(cover().carried(1), 0n);
  });
});
