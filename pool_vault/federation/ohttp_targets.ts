// The hosts an OHTTP client names inside an encapsulated request.

export const RELAYER_TARGET_HOST = "relayer.anonymous";
export const INDEXER_TARGET_HOST = "indexer.anonymous";

/// The base URL a client gives its relayer or indexer client when it is going through OHTTP.
export const obliviousBaseUrl = (host: string) => `https://${host}`;
