import { assert } from "chai";
import { Keypair, PublicKey } from "@solana/web3.js";
import { connectWallet, DetectedWallet } from "../app/src/pool/wallet";
import { perform } from "../app/src/pool/work";

type Handler = (publicKey?: { toBytes(): Uint8Array } | null) => void;

/// An injected wallet like Phantom's: `connect`, `signMessage`, and events.
function fakeProvider(account: PublicKey) {
  const handlers = new Map<string, Set<Handler>>();
  const provider = {
    connect: async () => ({ publicKey: account }),
    signMessage: async (message: Uint8Array) => ({ signature: Uint8Array.from({ length: 64 }, (_, i) => (message[i % message.length] + i) % 256) }),
    on: (event: string, handler: Handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    },
    off: (event: string, handler: Handler) => void handlers.get(event)?.delete(handler),
  };
  const emit = (event: string, arg?: PublicKey | null) => handlers.get(event)?.forEach((handler) => handler(arg));
  const listening = () => [...handlers.values()].reduce((n, set) => n + set.size, 0);
  return { wallet: { name: "Phantom", provider } as unknown as DetectedWallet, emit, listening };
}

describe("app session: ending it", () => {
  it("★ notices a wallet switching to another account, or to one not connected here", async () => {
    const account = Keypair.generate().publicKey;
    const { wallet, emit } = fakeProvider(account);
    const signer = await connectWallet(wallet);
    const seen: string[] = [];
    signer.watchAccount!((reason) => seen.push(reason));

    emit("accountChanged", account);
    assert.isEmpty(seen, "the same account again is not a switch");
    emit("accountChanged", Keypair.generate().publicKey);
    emit("accountChanged", null);
    emit("disconnect");
    assert.deepEqual(seen, ["switched", "switched", "disconnected"]);
  });

  it("stops listening when asked, so an old session's handler can't end a new one", async () => {
    const { wallet, emit, listening } = fakeProvider(Keypair.generate().publicKey);
    const signer = await connectWallet(wallet);
    const seen: string[] = [];
    const stop = signer.watchAccount!((reason) => seen.push(reason));
    assert.equal(listening(), 2);
    stop();
    assert.equal(listening(), 0);
    emit("disconnect");
    assert.isEmpty(seen);
  });

  it("has nothing to watch for a wallet without events", async () => {
    const { wallet } = fakeProvider(Keypair.generate().publicKey);
    const bare = { ...wallet, provider: { ...wallet.provider, on: undefined } } as unknown as DetectedWallet;
    assert.isUndefined((await connectWallet(bare)).watchAccount);
  });

  it("★ lets the wallet send only when told it broadcasts to this build's chain", async () => {
    const { wallet } = fakeProvider(Keypair.generate().publicKey);
    const calls: string[] = [];
    const sending = {
      ...wallet,
      provider: {
        ...wallet.provider,
        signTransaction: async (tx: unknown) => (calls.push("sign"), tx),
        signAndSendTransaction: async () => (calls.push("send"), { signature: "sig" }),
      },
    } as unknown as DetectedWallet;

    const tx = {} as never;
    await (await connectWallet(sending)).signTransaction!(tx);
    await (await connectWallet(sending, { broadcasts: false })).signTransaction!(tx);
    assert.deepEqual(calls, ["sign", "sign"], "off mainnet the app sends, so the wallet only signs");
    assert.equal(await (await connectWallet(sending, { broadcasts: true })).signTransaction!(tx), "sig");
    assert.deepEqual(calls, ["sign", "sign", "send"]);
  });

  it("★ the close job makes the worker forget the seed, not just the screen", async () => {
    const noArtifacts = async () => {
      throw new Error("no proving here");
    };
    await perform({ kind: "open", signature: new Uint8Array(64).fill(7) }, noArtifacts);
    const address = await perform({ kind: "note-address" } as any, noArtifacts);
    assert.isOk(address, "the seed is there while the session is open");

    await perform({ kind: "close" }, noArtifacts);
    let caught: unknown;
    await perform({ kind: "note-address" } as any, noArtifacts).catch((err) => (caught = err));
    assert.match(String(caught), /no session/);
  });
});
