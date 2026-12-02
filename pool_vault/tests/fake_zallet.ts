// The in-memory Zcash wallet the end-to-end bridge test runs against (scripts/fake_zallet.ts).

import { assert } from "chai";
import { decodeTextMemo, ZalletRpcError } from "../federation/zallet";
import { FakeZallet } from "../scripts/fake_zallet";

const wallet = () => new FakeZallet({ accountUuid: "federation-account", address: "u1federation", txFeeZat: 20_000n });

describe("fake Zallet", () => {
  it("lists received notes with their memos, confirmed once mined", async () => {
    const zcash = wallet();
    const txid = zcash.receive(100_500_000n, "zpool1:4:ab:u1refund");

    assert.isEmpty(await zcash.listUnspent(), "not listed until mined, as with Zallet");

    zcash.mine(3);
    const [deposit] = await zcash.listUnspent();
    assert.deepInclude(deposit, { txid, confirmations: 3, valueZat: 100_500_000, walletInternal: false, account_uuid: "federation-account" });
    assert.equal(decodeTextMemo(deposit.memo), "zpool1:4:ab:u1refund");
    assert.equal(await zcash.transactionConfirmations(txid), 3);
  });

  it("spends only what ZIP 315 allows: received notes after 10 confirmations, change after 3", async () => {
    const zcash = wallet();
    zcash.receive(50_000_000n);
    zcash.mine(9);
    let refused: unknown;
    await zcash.sendMany("u1federation", [{ address: "u1user", amountZat: 1_000_000n }]).catch((err) => (refused = err));
    assert.instanceOf(refused, ZalletRpcError, "nine confirmations isn't enough for a received note");

    zcash.mine(1);
    const [sent] = await zcash.waitForOperation(await zcash.sendMany("u1federation", [{ address: "u1user", amountZat: 1_000_000n }], "FullPrivacy"));
    assert.isEmpty(await zcash.listUnspent(), "the spent note is gone, and the change isn't listed until mined");
    assert.equal(await zcash.pendingChangeZat(sent, "federation-account"), 48_980_000n);

    zcash.mine(2);
    assert.isNull(await zcash.pendingChangeZat(sent, "federation-account"), "the listing shows the change once mined");
    assert.deepInclude((await zcash.listUnspent())[0], { valueZat: 48_980_000, walletInternal: true, confirmations: 2 });
    await zcash.sendMany("u1federation", [{ address: "u1user", amountZat: 1_000_000n }]).catch((err) => (refused = err));
    zcash.mine(1);
    await zcash.sendMany("u1federation", [{ address: "u1user", amountZat: 1_000_000n }]);
    assert.equal(zcash.receivedBy("u1user"), 2_000_000n);
    assert.equal(zcash.balanceZat(), 47_960_000n, "each send paid the network fee");
    assert.equal(zcash.sent[0].privacyPolicy, "FullPrivacy");
  });

  it("removes spent notes, so a deposit a payout consumes leaves the unspent list", async () => {
    const zcash = wallet();
    const deposit = zcash.receive(10_000_000n, "zpool1:4:ab");
    zcash.mine(10);
    await zcash.sendMany("u1federation", [{ address: "u1user", amountZat: 5_000_000n }]);

    assert.notInclude((await zcash.listUnspent()).map((note) => note.txid), deposit);
    assert.equal(await zcash.transactionConfirmations(deposit), 10, "the spent deposit's transaction can still be looked up");
  });

  it("lists 'no memo' for a note sent without one, as Zallet does, and still shows a spent note's memo", async () => {
    const zcash = wallet();
    zcash.receive(10_000_000n);
    const deposit = zcash.receive(10_000_000n, "zpool1:4:ab");
    zcash.mine(10);
    assert.equal((await zcash.listUnspent())[0].memo, "f6" + "00".repeat(511));

    await zcash.sendMany("u1federation", [{ address: "u1user", amountZat: 15_000_000n }]);
    assert.notInclude((await zcash.listUnspent()).map((note) => note.txid), deposit);
    assert.equal(decodeTextMemo((await zcash.outputMemo(deposit, "orchard", 0, "federation-account"))!), "zpool1:4:ab");
    assert.isNull(await zcash.outputMemo(deposit, "orchard", 0, "another-account"));
  });
});
