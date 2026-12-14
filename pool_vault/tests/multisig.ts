//! scripts/setup_multisig.ts, run as its CLI against a local validator with throwaway keys.

import * as anchor from "@coral-xyz/anchor";
import { assert } from "chai";
import { execFileSync } from "child_process";
import { readFileSync, writeFileSync } from "fs";
import * as path from "path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import type { Zcrypt } from "../target/types/zcrypt";

const RPC = process.env.ANCHOR_PROVIDER_URL ?? "http://127.0.0.1:8899";
const DIR = process.env.MULTISIG_TEST_DIR!;
const SCRIPT = path.resolve("scripts", "setup_multisig.ts");
const TS_NODE = path.resolve("node_modules", ".bin", "ts-node");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const TIMELOCK_SECS = 6;

const keyFile = (name: string, key: Keypair) => {
  const file = path.join(DIR, `${name}.json`);
  writeFileSync(file, JSON.stringify([...key.secretKey]));
  return file;
};

/// Runs the script; returns its output, or throws with it.
function run(...args: string[]): string {
  try {
    return execFileSync("node", [TS_NODE, "-T", "-P", path.resolve("tsconfig.json"), SCRIPT, ...args], {
      cwd: DIR,
      env: { ...process.env, ANCHOR_PROVIDER_URL: RPC },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: any) {
    throw new Error(`${err.stdout ?? ""}${err.stderr ?? ""}`);
  }
}

describe("moving the admin keys to a timelocked multisig", () => {
  const connection = new Connection(RPC, "confirmed");
  const upgrade = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path.join(DIR, "upgrade.json"), "utf8"))));
  const authority = Keypair.generate();
  const operator = Keypair.generate();
  const members = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const idl = JSON.parse(readFileSync(path.resolve("target", "idl", "zcrypt.json"), "utf8"));
  const program = new anchor.Program<Zcrypt>(idl, new anchor.AnchorProvider(connection, new anchor.Wallet(upgrade), { commitment: "confirmed" }));
  const federationConfig = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], program.programId)[0];
  const programData = PublicKey.findProgramAddressSync([program.programId.toBuffer()], LOADER)[0];
  let vault: PublicKey;

  const upgradeAuthority = async () => {
    const data = (await connection.getAccountInfo(programData))!.data;
    return data[12] === 1 ? new PublicKey(data.subarray(13, 45)) : null;
  };

  before(async () => {
    for (const key of [upgrade, authority, ...members]) {
      const signature = await connection.requestAirdrop(key.publicKey, 10 * LAMPORTS_PER_SOL);
      await connection.confirmTransaction(signature, "confirmed");
    }
    await program.methods
      .initializeFederation(authority.publicKey, operator.publicKey, [...Buffer.alloc(32)])
      .accounts({ payer: upgrade.publicKey, federationConfig, program: program.programId, programData, systemProgram: SystemProgram.programId } as any)
      .rpc();
  });

  it("refuses a timelock under a day unless told it's a test, and a wrong authority key", () => {
    const pks = members.map((m) => m.publicKey.toBase58()).join(",");
    assert.match(errorOf(() => run("create", "--members", pks, "--threshold", "2", "--timelock", "60")), /at least 86400/);
    assert.match(
      errorOf(() =>
        run("create", "--members", pks, "--threshold", "2", "--timelock", "60", "--allow-short-timelock",
          "--payer", path.join(DIR, "upgrade.json"), "--authority", keyFile("stranger", Keypair.generate()))
      ),
      /but the program's authority is/
    );
  });

  it("creates a 2-of-3, hands it the upgrade key, and proposes it as the federation authority", async () => {
    const out = run(
      "create", "--members", members.map((m) => m.publicKey.toBase58()).join(","), "--threshold", "2",
      "--timelock", String(TIMELOCK_SECS), "--allow-short-timelock",
      "--payer", path.join(DIR, "upgrade.json"), "--authority", keyFile("authority", authority),
      "--creator", keyFile("m0", members[0])
    );
    const state = JSON.parse(readFileSync(path.join(DIR, ".multisig.json"), "utf8"));
    vault = new PublicKey(state.vault);
    assert.include(out, "proposal 1 (accept_authority) created");
    assert.ok((await upgradeAuthority())!.equals(vault), "the upgrade key is the vault's at once");
    const config = await program.account.solFederationConfig.fetch(federationConfig);
    assert.ok(config.authority.equals(authority.publicKey), "the old authority keeps the role until the multisig accepts");
    assert.ok(config.pendingAuthority.equals(vault));
  });

  it("can't execute on one approval, or before the timelock; does after both", async () => {
    keyFile("m1", members[1]);
    keyFile("m2", members[2]);
    run("approve", "--member", path.join(DIR, "m0.json"), "--payer", path.join(DIR, "m0.json"));
    assert.match(errorOf(() => run("execute", "--member", path.join(DIR, "m0.json"), "--payer", path.join(DIR, "m0.json"))), /./);
    run("approve", "--member", path.join(DIR, "m1.json"), "--payer", path.join(DIR, "m1.json"));
    assert.match(
      errorOf(() => run("execute", "--member", path.join(DIR, "m2.json"), "--payer", path.join(DIR, "m2.json"))),
      /TimeLockNotReleased|0x1781|time ?lock/i
    );
    await new Promise((resolve) => setTimeout(resolve, (TIMELOCK_SECS + 3) * 1000));
    run("execute", "--member", path.join(DIR, "m2.json"), "--payer", path.join(DIR, "m2.json"));

    const config = await program.account.solFederationConfig.fetch(federationConfig);
    assert.ok(config.authority.equals(vault), "the multisig holds the federation authority");
    assert.ok(config.pendingAuthority.equals(PublicKey.default));
    assert.include(run("status"), "(the vault)");
  });

  it("leaves the old keys powerless", async () => {
    let acted = true;
    try {
      await program.methods
        .proposeAuthority(authority.publicKey)
        .accountsPartial({ federationConfig, authority: authority.publicKey })
        .signers([authority])
        .rpc();
    } catch {
      acted = false;
    }
    assert.isFalse(acted, "the old authority still acted");
    assert.ok((await program.account.solFederationConfig.fetch(federationConfig)).pendingAuthority.equals(PublicKey.default));
    assert.ok(!(await upgradeAuthority())!.equals(upgrade.publicKey));
  });
});

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected it to fail");
}
