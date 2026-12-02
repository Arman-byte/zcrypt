import { playgroundMode } from "./config";
import { localKeypairSigner } from "./local_signer";
import { WalletSigner } from "./pool/wallet";

export { localKeypairSigner };

export interface PlaygroundStack {
  programId: string;
  relayer: string;
  complianceRawPubHex: string;
  /// Missing from a stack.json written before testnet support: that was regtest.
  zcashNetwork?: "regtest" | "testnet" | "off";
  zcashBridge?: boolean;
  federationAddress: string;
  /// The playground's own Zcash user wallet — null on testnet.
  userAccount: string | null;
  userAddress: string | null;
  /// The fake 1Click's signing key (scripts/fake_one_click.ts).
  oneClickManagerPubkey?: string;
}

/// A ZIP 316 test-vector Orchard address (tests/fixtures/one_click_quote.json).
export const NO_ZCASH_TEST_ADDRESS =
  "u1ddnjsdcpm36r6aq79n3s68shjweksnmwtdltrh046s8m6xcws9ygyawalxx8n6hg6vegk0wh8zjnafxgh6msppjsljvyt0ynece3lvm0";

export class PlaygroundApi {
  private constructor(readonly stack: PlaygroundStack) {}

  /// Regtest: the playground mines blocks and has a Zallet of its own playing the user.
  get drivesZcash(): boolean {
    return (this.stack.zcashNetwork ?? "regtest") === "regtest";
  }

  get zcashNetwork(): "regtest" | "testnet" | "off" {
    return this.stack.zcashNetwork ?? "regtest";
  }

  /// The testnet demo: real testnet ZEC through the 1Click stand-in.
  get standIn(): boolean {
    return this.zcashNetwork === "testnet" && this.stack.zcashBridge === false;
  }

  /// Null when this isn't a playground build, or no local stack is running.
  static async open(): Promise<PlaygroundApi | null> {
    if (!playgroundMode) return null;
    try {
      const response = await fetch("/__playground/stack");
      if (!response.ok) return null;
      return new PlaygroundApi((await response.json()) as PlaygroundStack);
    } catch {
      return null;
    }
  }

  async mine(blocks = 1): Promise<number> {
    const { height } = await this.post<{ height: number }>("/__playground/mine", { blocks });
    return height;
  }

  async newAddress(): Promise<string> {
    const { address } = await this.post<{ address: string }>("/__playground/new-address", {
      accountUuid: this.stack.userAccount,
    });
    return address;
  }

  async sendDeposit(payment: { toAddress: string; amountZat: string; memoHex: string }): Promise<string> {
    const { opid } = await this.post<{ opid: string }>("/__playground/send", {
      fromAddress: this.stack.userAddress,
      ...payment,
    });
    return opid;
  }

  get oneClickManagerPubkey(): string | null {
    return this.stack.oneClickManagerPubkey ?? null;
  }

  async nearPay(depositAddress: string, amountZat?: bigint): Promise<void> {
    await this.post("/__playground/near-pay", { depositAddress, ...(amountZat !== undefined ? { amountZat: amountZat.toString() } : {}) });
  }

  async log(): Promise<string[]> {
    const response = await fetch("/__playground/log");
    if (!response.ok) return [];
    return ((await response.json()) as { lines: string[] }).lines;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer?.error ?? `HTTP ${response.status}`);
    return answer as T;
  }
}

/// The playground's own user wallet, so the browser and the CLI derive the same notes.
export async function loadPlaygroundWallet(): Promise<WalletSigner> {
  const response = await fetch("/__playground/user-key");
  if (!response.ok) throw new Error(`no playground wallet: ${(await response.json()).error ?? response.status}`);
  return localKeypairSigner(Uint8Array.from(await response.json()));
}
