// Connecting a browser wallet.

import { Keypair, PublicKey, Transaction } from "@solana/web3.js";

/// What the app needs from a wallet: its address, and a signature over a message.
export interface WalletSigner {
  publicKey: PublicKey;
  label: string;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  /// Signs — or signs and sends — a Solana transaction.
  signTransaction?(transaction: Transaction): Promise<Transaction | string>;
  /// Present only when the page holds the key itself (the playground).
  keypair?: Keypair;
  watchAccount?(onChange: (reason: "switched" | "disconnected") => void): () => void;
}

interface InjectedProvider {
  publicKey?: { toBytes(): Uint8Array } | null;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: { toBytes(): Uint8Array } }>;
  signMessage(message: Uint8Array, display?: string): Promise<{ signature: Uint8Array } | Uint8Array>;
  signAndSendTransaction?(transaction: Transaction): Promise<{ signature: string }>;
  signTransaction?(transaction: Transaction): Promise<Transaction>;
  on?(event: "accountChanged" | "disconnect", handler: (publicKey?: { toBytes(): Uint8Array } | null) => void): void;
  off?(event: "accountChanged" | "disconnect", handler: (publicKey?: { toBytes(): Uint8Array } | null) => void): void;
  removeListener?(event: "accountChanged" | "disconnect", handler: (publicKey?: { toBytes(): Uint8Array } | null) => void): void;
}

export interface DetectedWallet {
  name: string;
  provider: InjectedProvider;
}

/// The wallets this browser has.
export function detectWallets(): DetectedWallet[] {
  const window_ = window as unknown as {
    phantom?: { solana?: InjectedProvider };
    solflare?: InjectedProvider & { isSolflare?: boolean };
    solana?: InjectedProvider & { isPhantom?: boolean };
  };
  const found: DetectedWallet[] = [];
  const phantom = window_.phantom?.solana ?? (window_.solana?.isPhantom ? window_.solana : undefined);
  if (phantom) found.push({ name: "Phantom", provider: phantom });
  if (window_.solflare?.isSolflare) found.push({ name: "Solflare", provider: window_.solflare });
  // A wallet that injects only `window.solana` and claims nothing specific.
  if (found.length === 0 && window_.solana) found.push({ name: "your wallet", provider: window_.solana });
  return found;
}

/// `broadcasts`: whether the wallet may send what it signs (config.ts's `walletBroadcasts`).
export async function connectWallet(
  wallet: DetectedWallet,
  { broadcasts = false }: { broadcasts?: boolean } = {}
): Promise<WalletSigner> {
  const { publicKey } = await wallet.provider.connect();
  const provider = wallet.provider;
  const connected = new PublicKey(publicKey.toBytes());
  return {
    publicKey: connected,
    label: wallet.name,
    // The session's notes, stealth wallets and seed all belong to the account that signed.
    watchAccount: provider.on
      ? (onChange) => {
          const onAccount = (next?: { toBytes(): Uint8Array } | null) => {
            // Null: the wallet switched to an account this site isn't connected to.
            if (!next || !new PublicKey(next.toBytes()).equals(connected)) onChange("switched");
          };
          const onDisconnect = () => onChange("disconnected");
          provider.on!("accountChanged", onAccount);
          provider.on!("disconnect", onDisconnect);
          return () => {
            const off = (provider.off ?? provider.removeListener)?.bind(provider);
            off?.("accountChanged", onAccount);
            off?.("disconnect", onDisconnect);
          };
        }
      : undefined,
    signMessage: async (message) => {
      const signed = await provider.signMessage(message, "utf8");
      // Phantom returns { signature }, some wallets return the bytes.
      return signed instanceof Uint8Array ? signed : signed.signature;
    },
    signTransaction: (() => {
      const sendsHere = broadcasts ? provider.signAndSendTransaction?.bind(provider) : undefined;
      const signs = provider.signTransaction?.bind(provider);
      if (sendsHere) return async (transaction: Transaction) => (await sendsHere(transaction)).signature;
      return signs;
    })(),
  };
}
