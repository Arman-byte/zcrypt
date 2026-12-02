import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { randomBytes } from "crypto";
import { assert, config as chaiConfig } from "chai";
chaiConfig.truncateThreshold = 0;
import { SolZcashBridge } from "../target/types/sol_zcash_bridge";
import { UNCAPPED_TIER_LIMITS, programDataPda } from "../scripts/sol_pool";
import { poolAssetTreePda, poolAssetVaultPda, splPoolAssetPda } from "../scripts/join_split";

async function expectError(promise: Promise<unknown>, errorCode: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.include(err.toString(), errorCode);
    return;
  }
  assert.fail(`expected transaction to fail with ${errorCode}`);
}

describe("sol_zcash_bridge", () => {
  anchor.setProvider(anchor.AnchorProvider.env());
  const provider = anchor.getProvider() as anchor.AnchorProvider;
  const program = anchor.workspace.solZcashBridge as Program<SolZcashBridge>;

  const federationAuthority = Keypair.generate();
  const federationOperator = Keypair.generate();
  const complianceViewingPubkey = randomBytes(32);
  // Clear of the ids the other suites create.
  const ASSET_ID = 200;

  const [federationConfigPda] = PublicKey.findProgramAddressSync([Buffer.from("sol_federation")], program.programId);

  const initializeAccounts = (payer: PublicKey) => ({
    payer,
    federationConfig: federationConfigPda,
    program: program.programId,
    programData: programDataPda(program.programId),
    systemProgram: SystemProgram.programId,
  });

  const createAssetAs = (signer: Keypair, assetId: number) =>
    program.methods
      .createSplPoolAsset(assetId, UNCAPPED_TIER_LIMITS)
      .accounts({
        payer: provider.wallet.publicKey,
        federationConfig: federationConfigPda,
        authority: signer.publicKey,
        mint: NATIVE_MINT,
        splPoolAsset: splPoolAssetPda(program.programId, assetId),
        poolAssetTree: poolAssetTreePda(program.programId, assetId),
        poolTokenVault: poolAssetVaultPda(program.programId, assetId),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([signer])
      .rpc();

  before(async () => {
    for (const key of [federationAuthority, federationOperator]) {
      await provider.connection.confirmTransaction(
        await provider.connection.requestAirdrop(key.publicKey, LAMPORTS_PER_SOL),
        "confirmed"
      );
    }
  });

  it("refuses to initialize for anyone but the program's upgrade authority", async () => {
    // Otherwise whoever called first after the deploy would pick both roles.
    const stranger = Keypair.generate();
    await provider.connection.confirmTransaction(
      await provider.connection.requestAirdrop(stranger.publicKey, LAMPORTS_PER_SOL)
    );
    await expectError(
      program.methods
        .initializeFederation(stranger.publicKey, Keypair.generate().publicKey, [...Buffer.alloc(32)])
        .accounts(initializeAccounts(stranger.publicKey))
        .signers([stranger])
        .rpc(),
      "NotUpgradeAuthority"
    );
  });

  it("refuses one key holding both the authority and the operator role", async () => {
    await expectError(
      program.methods
        .initializeFederation(federationAuthority.publicKey, federationAuthority.publicKey, [...Buffer.alloc(32)])
        .accounts(initializeAccounts(provider.wallet.publicKey))
        .rpc(),
      "InvalidRoleKeys"
    );
  });

  it("initializes the federation config", async () => {
    await program.methods
      .initializeFederation(federationAuthority.publicKey, federationOperator.publicKey, [...complianceViewingPubkey])
      .accounts(initializeAccounts(provider.wallet.publicKey))
      .rpc();

    const config = await program.account.solFederationConfig.fetch(federationConfigPda);
    assert.ok(config.authority.equals(federationAuthority.publicKey));
    assert.ok(config.operator.equals(federationOperator.publicKey));
    assert.ok(config.pendingAuthority.equals(PublicKey.default), "no handover in progress");
    assert.equal(config.paused, false);
    assert.deepEqual(Buffer.from(config.complianceViewingPubkey), complianceViewingPubkey);
  });

  it("the authority creates a pool asset", async () => {
    await createAssetAs(federationAuthority, ASSET_ID);
    const asset = await program.account.splPoolAsset.fetch(splPoolAssetPda(program.programId, ASSET_ID));
    assert.equal(asset.assetId, ASSET_ID);
    assert.ok(asset.mint.equals(NATIVE_MINT));
    assert.equal(asset.limits.outstanding.toString(), "0");
  });

  it("the operator can't create pool assets", async () => {
    await expectError(createAssetAs(federationOperator, ASSET_ID + 1), "ConstraintHasOne");
  });

  it("the authority replaces the operator, but never with its own key", async () => {
    const setOperatorAs = (signer: Keypair, operator: PublicKey) =>
      program.methods
        .setOperator(operator)
        .accounts({ federationConfig: federationConfigPda, authority: signer.publicKey })
        .signers([signer])
        .rpc();
    const newOperator = Keypair.generate();

    await expectError(setOperatorAs(federationOperator, newOperator.publicKey), "ConstraintHasOne");
    await expectError(setOperatorAs(federationAuthority, federationAuthority.publicKey), "InvalidRoleKeys");
    await setOperatorAs(federationAuthority, newOperator.publicKey);
    assert.ok((await program.account.solFederationConfig.fetch(federationConfigPda)).operator.equals(newOperator.publicKey));

    await setOperatorAs(federationAuthority, federationOperator.publicKey);
  });

  it("hands the authority over only once the proposed key accepts", async () => {
    const newAuthority = Keypair.generate();
    const stranger = Keypair.generate();
    const propose = (signer: Keypair, proposed: PublicKey) =>
      program.methods
        .proposeAuthority(proposed)
        .accounts({ federationConfig: federationConfigPda, authority: signer.publicKey })
        .signers([signer])
        .rpc();
    const accept = (signer: Keypair) =>
      program.methods
        .acceptAuthority()
        .accountsPartial({ federationConfig: federationConfigPda, newAuthority: signer.publicKey })
        .signers([signer])
        .rpc();

    await expectError(accept(newAuthority), "NotPendingAuthority");
    await expectError(propose(stranger, stranger.publicKey), "ConstraintHasOne");
    await expectError(propose(federationAuthority, federationOperator.publicKey), "InvalidRoleKeys");

    await propose(federationAuthority, newAuthority.publicKey);
    assert.ok(
      (await program.account.solFederationConfig.fetch(federationConfigPda)).authority.equals(federationAuthority.publicKey),
      "nothing changes until the new key accepts"
    );
    await expectError(accept(stranger), "NotPendingAuthority");

    await accept(newAuthority);
    const config = await program.account.solFederationConfig.fetch(federationConfigPda);
    assert.ok(config.authority.equals(newAuthority.publicKey));
    assert.ok(config.pendingAuthority.equals(PublicKey.default));
    await expectError(propose(federationAuthority, stranger.publicKey), "ConstraintHasOne");
  });
});
