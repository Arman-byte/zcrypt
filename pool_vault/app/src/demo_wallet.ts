import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { demoMode } from "./config";
import { DEMO_WALLET_LABEL } from "./demo";
import { localKeypairSigner } from "./local_signer";
import { WalletSigner } from "./pool/wallet";

const STORAGE_KEY = "zcrypt.demo-wallet.v1";

/// The demo wallet's key, created on first use and kept in this browser.
function storedSecret(): Uint8Array | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved ? bs58.decode(saved) : null;
  } catch {
    return null;
  }
}

let unsaved: Keypair | null = null;

/// The demo wallet, and whether it will still be here after a reload.
export function loadDemoWallet(): { signer: WalletSigner; kept: boolean } {
  if (!demoMode) throw new Error("this build has no demo wallet");
  const saved = storedSecret();
  if (saved) return { signer: localKeypairSigner(saved, DEMO_WALLET_LABEL), kept: true };
  const keypair = unsaved ?? Keypair.generate();
  let kept = false;
  try {
    localStorage.setItem(STORAGE_KEY, bs58.encode(keypair.secretKey));
    kept = localStorage.getItem(STORAGE_KEY) !== null;
  } catch {
    // Kept for this page only.
  }
  unsaved = kept ? null : keypair;
  return { signer: localKeypairSigner(keypair.secretKey, DEMO_WALLET_LABEL), kept };
}

/// Throws the demo wallet away, and with it every note it owns.
export function forgetDemoWallet(): void {
  unsaved = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing kept.
  }
}
