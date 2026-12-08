// Where the app points.

import { keysFromHex } from "./api/oblivious";

export interface Endpoints {
  relayerUrl: string;
  indexerUrl: string;
  solanaRpcUrl: string;
  /// Only set in playground mode: the local control server.
  playgroundUrl: string | null;
  obliviousRelayUrl: string;
  /// Shown in the status strip, e.g. "Zcash mainnet · Solana mainnet".
  networkLabel: string;
  explorerTxUrl: string;
}

const env = import.meta.env;

const PLAYGROUND_DEFAULTS = {
  relayerUrl: "/relayer",
  indexerUrl: "/indexer",
  solanaRpcUrl: "/solana",
  playgroundUrl: "",
  /// The dev relay `scripts/playground_serve.ts` starts in front of its gateway, proxied like the rest.
  obliviousRelayUrl: "/ohttp-relay",
};

export const playgroundMode: boolean = __PLAYGROUND__;

export const demoMode: boolean = __DEMO__;

/// What the demo build runs on the Zcash side: `demo_public.sh up --no-zcash` builds with "off".
export const demoZcash: "testnet" | "off" = env.VITE_DEMO_ZCASH === "off" ? "off" : "testnet";

export const demoWalletOnly: boolean = demoMode && env.VITE_ALL_WALLETS !== "1";

/// web3.js insists on an absolute URL, while fetch is happy with a path.
const absolute = (url: string) =>
  url.startsWith("/") && typeof window !== "undefined" ? `${window.location.origin}${url}` : url;

export const endpoints: Endpoints = {
  relayerUrl: env.VITE_RELAYER_URL ?? (playgroundMode ? PLAYGROUND_DEFAULTS.relayerUrl : ""),
  indexerUrl: env.VITE_INDEXER_URL ?? (playgroundMode ? PLAYGROUND_DEFAULTS.indexerUrl : ""),
  solanaRpcUrl: absolute(env.VITE_SOLANA_RPC_URL ?? (playgroundMode ? PLAYGROUND_DEFAULTS.solanaRpcUrl : "")),
  playgroundUrl: playgroundMode ? env.VITE_PLAYGROUND_URL ?? PLAYGROUND_DEFAULTS.playgroundUrl : null,
  obliviousRelayUrl: env.VITE_OHTTP_RELAY_URL ?? (playgroundMode ? PLAYGROUND_DEFAULTS.obliviousRelayUrl : ""),
  networkLabel: env.VITE_NETWORK_LABEL ?? "",
  explorerTxUrl: env.VITE_EXPLORER_TX_URL ?? "",
};

/// Whether a wallet may broadcast the transactions it signs.
export const walletBroadcasts: boolean = !playgroundMode && env.VITE_SOLANA_CLUSTER === "mainnet-beta";

export const JOIN_SPLIT_CIRCUIT = {
  wasmUrl: `${import.meta.env.BASE_URL}circuits/joinsplit_typed.wasm`,
  zkeyUrl: `${import.meta.env.BASE_URL}circuits/joinsplit_typed_final.zkey`,
};

/// The gateway's published `application/ohttp-keys` document as hex, pinned when this bundle was built.
const pinnedGatewayKeysHex: string = env.VITE_OHTTP_KEYS ?? "";

/// How this build reaches the relayer and the indexer, or null when it reaches them directly.
export function obliviousSettings(): { relayUrl: string; keys: () => Promise<Uint8Array>; pinnedAtBuild: boolean } | null {
  if (!endpoints.obliviousRelayUrl) return null;
  if (pinnedGatewayKeysHex) {
    return { relayUrl: endpoints.obliviousRelayUrl, keys: async () => keysFromHex(pinnedGatewayKeysHex), pinnedAtBuild: true };
  }
  if (!playgroundMode) return null;
  return { relayUrl: endpoints.obliviousRelayUrl, keys: playgroundGatewayKeys, pinnedAtBuild: false };
}

async function playgroundGatewayKeys(): Promise<Uint8Array> {
  const response = await fetch("/__playground/stack");
  const stack = response.ok ? ((await response.json()) as { ohttpKeysHex?: string }) : {};
  if (!stack.ohttpKeysHex) {
    throw new Error(
      "the local stack published no OHTTP gateway key — restart ./scripts/playground.sh up, or run the dev server " +
        "with VITE_OHTTP_RELAY_URL= to talk to the services directly"
    );
  }
  return keysFromHex(stack.ohttpKeysHex);
}

/// What is missing before the app can do anything, in plain words.
export function configurationProblems(): string[] {
  const problems: string[] = [];
  if (!obliviousSettings()) {
    if (!endpoints.relayerUrl) problems.push("VITE_RELAYER_URL is not set: the app has no relayer to spend through.");
    if (!endpoints.indexerUrl) problems.push("VITE_INDEXER_URL is not set: the app can't sync an asset, so it can't prove anything.");
  }
  if (!endpoints.solanaRpcUrl) problems.push("VITE_SOLANA_RPC_URL is not set: the app can't read the pool's state.");
  if (pinnedGatewayKeysHex && !endpoints.obliviousRelayUrl) {
    problems.push("VITE_OHTTP_KEYS is set but VITE_OHTTP_RELAY_URL is not: there is a gateway key and nowhere to send it.");
  }
  if (!playgroundMode && endpoints.obliviousRelayUrl && !pinnedGatewayKeysHex) {
    problems.push(
      "VITE_OHTTP_RELAY_URL is set but VITE_OHTTP_KEYS is not: this build has no pinned gateway key, and it will not " +
        "fetch one — that is what would let a gateway hand this user a key of its own."
    );
  }
  return problems;
}
