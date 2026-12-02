import { Keypair } from "@solana/web3.js";
import nacl from "tweetnacl";
import { WalletSigner } from "./pool/wallet";

export function localKeypairSigner(secretKey: Uint8Array, label = "local playground wallet"): WalletSigner {
  const keypair = Keypair.fromSecretKey(secretKey);
  return {
    publicKey: keypair.publicKey,
    label,
    signMessage: async (message) => nacl.sign.detached(message, keypair.secretKey),
    signTransaction: async (transaction) => {
      transaction.partialSign(keypair);
      return transaction;
    },
    keypair,
  };
}
