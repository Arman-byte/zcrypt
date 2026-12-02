import { demoMode } from "./config";

const env = import.meta.env;

const DEMO_URL: string = env.VITE_DEMO_URL ?? "";

/// The stand-in's quote-signing key, pinned when the demo is built, as a real build pins 1Click's.
export const DEMO_WALLET_LABEL = "demo wallet";

export const demoOneClickManagerPubkey: string | undefined = (demoMode && env.VITE_ONE_CLICK_MANAGER_PUBKEY) || undefined;

export interface DemoInfo {
  /// The demo's own Zcash wallet, for a refund or an exit: testers have none.
  zcashAddress: string | null;
  /// The largest deposit that wallet could send for a tester now; null when the faucet doesn't know.
  canSendZat: bigint | null;
  maxSendZat: bigint;
  sendsLeft: number;
  budgetLeftZat: bigint;
  solPerRequest: number;
  solRequestsLeft: number;
  /// Test USDC per request, in base units; null when the demo has none.
  usdcPerRequest: bigint | null;
  usdcRequestsLeft: number;
}

export class DemoApi {
  zcashAddress: string | null = null;

  private constructor() {}

  /// Null unless this is a demo build and its faucet answers.
  static async open(): Promise<DemoApi | null> {
    if (!demoMode) return null;
    const api = new DemoApi();
    try {
      api.zcashAddress = (await api.info()).zcashAddress;
      return api;
    } catch {
      return null;
    }
  }

  async info(): Promise<DemoInfo> {
    const answer = await this.call<{
      zcashAddress: string | null;
      canSendZat: string | null;
      maxSendZat: string;
      sendsLeft: number;
      budgetLeftZat: string;
      solPerRequest: number;
      solRequestsLeft: number;
      usdcPerRequest: string | null;
      usdcRequestsLeft: number;
    }>("GET", "/demo/info");
    return {
      ...answer,
      canSendZat: answer.canSendZat === null ? null : BigInt(answer.canSendZat),
      maxSendZat: BigInt(answer.maxSendZat),
      budgetLeftZat: BigInt(answer.budgetLeftZat),
      usdcPerRequest: answer.usdcPerRequest === null ? null : BigInt(answer.usdcPerRequest),
    };
  }

  async sendTestZec(depositAddress: string, short = false): Promise<void> {
    await this.call("POST", "/demo/send-test-zec", { depositAddress, short });
  }

  async sol(address: string): Promise<void> {
    await this.call("POST", "/demo/sol", { address });
  }

  async usdc(address: string): Promise<void> {
    await this.call("POST", "/demo/usdc", { address });
  }

  private async call<T>(method: "GET" | "POST", route: string, body?: unknown): Promise<T> {
    const response = await fetch(`${DEMO_URL}${route}`, {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const answer = (await response.json().catch(() => ({}))) as { message?: string };
    if (!response.ok) throw new Error(answer.message ?? `the demo faucet answered HTTP ${response.status}`);
    return answer as T;
  }
}
