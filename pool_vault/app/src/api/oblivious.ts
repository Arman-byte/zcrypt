// The app's network hop: Oblivious HTTP (RFC 9458) in the browser.

import type { OHTTPClient } from "ohttp-ts";
import { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST, obliviousBaseUrl } from "@repo/federation/ohttp_targets";

export class ObliviousHttpError extends Error {
  readonly name = "ObliviousHttpError";
}

export interface ObliviousTransport {
  relayerUrl: string;
  indexerUrl: string;
  /// Drop-in for `fetch`, for those clients' `fetchImpl`.
  fetch: typeof fetch;
  /// Where the encapsulated requests go — shown to the user, since who runs it is the whole assumption.
  relayUrl: string;
}

/// Builds the transport.
export function obliviousTransport(options: { relayUrl: string; keys: () => Promise<Uint8Array> }): ObliviousTransport {
  let client: Promise<OHTTPClient> | null = null;
  const ready = () => (client ??= openClient(options.keys).catch((err) => ((client = null), Promise.reject(err))));
  /// Throw away the client we built, so the next request asks the key source again.
  const forget = () => {
    client = null;
  };

  const send: typeof fetch = async (input, init) => {
    const ohttp = await ready();
    const request = new Request(input, init);
    let encapsulated: Awaited<ReturnType<OHTTPClient["encapsulateRequest"]>>;
    try {
      encapsulated = await ohttp.encapsulateRequest(request);
    } catch (err) {
      throw new ObliviousHttpError(`this page couldn't encrypt the request to the operator's gateway (${detail(err)})`);
    }

    let relayed: Response;
    try {
      relayed = await fetch(options.relayUrl, {
        ...encapsulated.init,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
    } catch (err) {
      throw new ObliviousHttpError(
        `can't reach the privacy relay at ${options.relayUrl} — nothing was sent, and this app won't fall back to ` +
          `contacting the operator directly, which would show them your address (${detail(err)})`
      );
    }
    if (!relayed.ok) {
      if (relayed.status < 500) forget();
      throw new ObliviousHttpError(
        relayed.status >= 500
          ? `the privacy relay or the operator's gateway isn't answering (HTTP ${relayed.status}) — one of them is down`
          : `the operator's gateway didn't recognise the key this page sealed to (HTTP ${relayed.status}). ` +
            `Reload the page: if its key has changed, that is when this page picks the new one up. If reloading ` +
            `doesn't help, the gateway is serving a key this build didn't pin, which is worth investigating rather ` +
            `than working around.`
      );
    }

    try {
      return await encapsulated.context.decapsulateResponse(relayed);
    } catch (err) {
      forget();
      throw new ObliviousHttpError(
        `the answer didn't decrypt: it wasn't sealed by the gateway this build pinned (${detail(err)}). ` +
          `Reload the page to re-read the key.`
      );
    }
  };

  return {
    relayerUrl: obliviousBaseUrl(RELAYER_TARGET_HOST),
    indexerUrl: obliviousBaseUrl(INDEXER_TARGET_HOST),
    relayUrl: options.relayUrl,
    fetch: send,
  };
}

async function openClient(keys: () => Promise<Uint8Array>): Promise<OHTTPClient> {
  const [hpke, ohttp, pinned] = await Promise.all([import("hpke"), import("ohttp-ts"), keys()]);
  if (pinned.length === 0) throw new ObliviousHttpError("this build has no pinned gateway key, so it can't reach anything privately");
  const suite = new hpke.CipherSuite(hpke.KEM_DHKEM_X25519_HKDF_SHA256, hpke.KDF_HKDF_SHA256, hpke.AEAD_AES_128_GCM);
  try {
    return new ohttp.OHTTPClient(suite, ohttp.KeyConfig.select(suite, ohttp.KeyConfig.parseMultiple(pinned)));
  } catch (err) {
    throw new ObliviousHttpError(`the pinned gateway key isn't a usable ohttp-keys document (${detail(err)})`);
  }
}

const detail = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function keysFromHex(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/, "");
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new ObliviousHttpError("the pinned gateway key must be an even-length hex string");
  }
  return Uint8Array.from(clean.match(/../g)!.map((byte) => parseInt(byte, 16)));
}
