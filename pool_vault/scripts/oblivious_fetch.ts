import type { OHTTPClient } from "ohttp-ts";
import { importEsm } from "./esm_import";

export class ObliviousHttpClient {
  private constructor(private readonly client: OHTTPClient, private readonly relayUrl: string) {}

  static async create(pinnedKeys: Uint8Array, relayUrl: string): Promise<ObliviousHttpClient> {
    const hpke = await importEsm<typeof import("hpke")>("hpke");
    const { KeyConfig, OHTTPClient: Client } = await importEsm<typeof import("ohttp-ts")>("ohttp-ts");
    const suite = new hpke.CipherSuite(hpke.KEM_DHKEM_X25519_HKDF_SHA256, hpke.KDF_HKDF_SHA256, hpke.AEAD_AES_128_GCM);
    return new ObliviousHttpClient(new Client(suite, KeyConfig.select(suite, KeyConfig.parseMultiple(pinnedKeys))), relayUrl);
  }

  /// Sends `request` through the relay and returns the target's response.
  async fetch(request: Request): Promise<Response> {
    const { init, context } = await this.client.encapsulateRequest(request);
    // `credentials: "omit"` stops a browser attaching the relay's own cookies.
    const relayed = await fetch(this.relayUrl, { ...init, credentials: "omit", referrerPolicy: "no-referrer" });
    if (!relayed.ok) throw new Error(`OHTTP relay or gateway refused the request (HTTP ${relayed.status})`);
    return context.decapsulateResponse(relayed);
  }
}

/// Whether a gateway's currently published keys are the ones this client pinned.
export function samePublishedKeys(pinned: Uint8Array, published: Uint8Array): boolean {
  return pinned.length === published.length && pinned.every((byte, i) => byte === published[i]);
}
