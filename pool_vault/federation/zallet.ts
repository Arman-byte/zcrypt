export interface UnspentOutput {
  txid: string;
  pool: string; // "sapling" | "orchard" | "transparent" | newer pools
  outindex?: number;
  confirmations: number;
  account_uuid?: string;
  address?: string;
  value: number;
  valueZat: number;
  /// Hex, omitted for transparent outputs.
  memo?: string;
  is_watch_only: boolean;
  walletInternal: boolean;
}

export interface Payment {
  address: string;
  amountZat: bigint;
  memoHex?: string;
}

interface OperationStatus {
  id: string;
  status: "queued" | "executing" | "success" | "failed" | "cancelled";
  result?: { txid?: string; txids?: string[]; broadcast?: boolean };
  error?: { code: number; message: string };
}

/// What `z_listunifiedreceivers` returns: one entry per receiver the unified address actually contains.
export interface UnifiedReceivers {
  p2pkh?: string;
  p2sh?: string;
  sapling?: string;
  orchard?: string;
}

export const ZALLET_ERROR_CODES = { INVALID_ADDRESS_OR_KEY: -5, INVALID_PARAMETER: -8 } as const;

/// Zallet answered and refused the call — for `z_sendmany`, nothing was sent.
export class ZalletRpcError extends Error {
  constructor(readonly method: string, readonly code: number | undefined, message: string) {
    super(message);
    this.name = "ZalletRpcError";
  }
}

export class ZalletOperationFailedError extends Error {
  constructor(readonly operationId: string, readonly status: string, message: string) {
    super(message);
    this.name = "ZalletOperationFailedError";
  }
}

export function decodeTextMemo(memoHex?: string): string | null {
  if (!memoHex) return null;
  const bytes = Buffer.from(memoHex, "hex");
  if (bytes.length === 0 || bytes[0] > 0xf4) return null;
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/// `memo` when it really is one — 512 bytes of hex — and null otherwise.
export function readableMemoHex(memo?: string): string | null {
  return memo !== undefined && /^[0-9a-fA-F]{1024}$/.test(memo) ? memo : null;
}

function zatToZec(zat: bigint): number {
  return Number(zat) / 1e8;
}

export class ZalletClient {
  constructor(
    private readonly url: string,
    private readonly auth?: { user: string; password: string }
  ) {}

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.auth) {
      headers.Authorization = `Basic ${Buffer.from(`${this.auth.user}:${this.auth.password}`).toString("base64")}`;
    }
    const response = await (globalThis as any).fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${Date.now()}`, method, params }),
    });
    const text: string = await response.text();
    let payload: any;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Zallet ${method}: HTTP ${response.status}, non-JSON body: ${text.slice(0, 200)}`);
    }
    if (payload.error) {
      throw new ZalletRpcError(method, payload.error.code, `Zallet ${method} failed: ${payload.error.message ?? JSON.stringify(payload.error)}`);
    }
    return payload.result as T;
  }

  listUnspent(minconf = 1): Promise<UnspentOutput[]> {
    return this.call("z_listunspent", [minconf]);
  }

  viewTransaction(txid: string): Promise<any> {
    return this.call("z_viewtransaction", [txid]);
  }

  async transactionExpiry(txid: string): Promise<{ status: string; expiryHeight: number; chainHeight: number } | null> {
    let transaction: any;
    try {
      transaction = await this.viewTransaction(txid);
    } catch (err) {
      if (err instanceof ZalletRpcError && err.code === ZALLET_ERROR_CODES.INVALID_ADDRESS_OR_KEY) return null;
      throw err;
    }
    const chainHeight = await this.chainHeight();
    const expiryHeight = Number(transaction?.expiryheight);
    if (typeof transaction?.status !== "string" || !Number.isFinite(chainHeight) || !Number.isFinite(expiryHeight)) {
      throw new Error(`Zallet gave no status, expiry height or chain tip for a transaction`);
    }
    return { status: transaction.status, expiryHeight, chainHeight };
  }

  /// The height of the node's chain tip, from getwalletstatus.
  async chainHeight(): Promise<number> {
    const status = await this.call<{ node_tip?: { height?: number } }>("getwalletstatus", []);
    const height = Number(status?.node_tip?.height);
    if (!Number.isInteger(height) || height < 0) throw new Error("Zallet gave no chain tip height");
    return height;
  }

  /// Confirmations of a wallet transaction, from z_viewtransaction's `confirmations` field.
  async transactionConfirmations(txid: string): Promise<number> {
    let transaction: any;
    try {
      transaction = await this.viewTransaction(txid);
    } catch (err) {
      if (err instanceof ZalletRpcError && err.code === ZALLET_ERROR_CODES.INVALID_ADDRESS_OR_KEY) return 0;
      throw err;
    }
    const confirmations = Number(transaction?.confirmations);
    return Number.isFinite(confirmations) && confirmations > 0 ? confirmations : 0;
  }

  async outputMemo(txid: string, pool: string, outputIndex: number, accountUuid: string): Promise<string | null> {
    let transaction: any;
    try {
      transaction = await this.viewTransaction(txid);
    } catch (err) {
      if (err instanceof ZalletRpcError && err.code === ZALLET_ERROR_CODES.INVALID_ADDRESS_OR_KEY) return null;
      throw err;
    }
    const indexField = pool === "sapling" ? "output" : "action";
    const output = (transaction?.outputs ?? []).find(
      (o: any) => o.pool === pool && o[indexField] === outputIndex && o.account_uuid === accountUuid
    );
    return readableMemoHex(output?.memo);
  }

  async pendingChangeZat(txid: string, accountUuid: string): Promise<bigint | null> {
    let transaction: any;
    try {
      transaction = await this.viewTransaction(txid);
    } catch (err) {
      if (err instanceof ZalletRpcError && err.code === ZALLET_ERROR_CODES.INVALID_ADDRESS_OR_KEY) return null;
      throw err;
    }
    if (transaction?.status !== "waiting" && transaction?.status !== "expiringsoon") return null;
    return (transaction.outputs ?? [])
      .filter((o: any) => o.walletInternal && o.account_uuid === accountUuid)
      .reduce((sum: bigint, o: any) => sum + BigInt(o.valueZat), 0n);
  }

  getAddressForAccount(accountUuid: string, receiverTypes?: string[]): Promise<{ address: string }> {
    return this.call("z_getaddressforaccount", receiverTypes ? [accountUuid, receiverTypes] : [accountUuid]);
  }

  getBalanceForAccount(accountUuid: string, minconf?: number): Promise<any> {
    return this.call("z_getbalanceforaccount", minconf === undefined ? [accountUuid] : [accountUuid, minconf]);
  }

  listUnifiedReceivers(unifiedAddress: string): Promise<UnifiedReceivers> {
    return this.call("z_listunifiedreceivers", [unifiedAddress]);
  }

  async payoutAddressProblem(address: string): Promise<string | null> {
    let receivers: UnifiedReceivers;
    try {
      receivers = await this.listUnifiedReceivers(address);
    } catch (err) {
      if (!(err instanceof ZalletRpcError)) throw err;
      if (err.code === ZALLET_ERROR_CODES.INVALID_ADDRESS_OR_KEY) return "not a valid Zcash address";
      if (err.code === ZALLET_ERROR_CODES.INVALID_PARAMETER) {
        return "not a unified address for this network (legacy Sapling and transparent addresses aren't accepted)";
      }
      // Zallet's error messages can echo call parameters; keep the address out of logs.
      throw new Error(`Zallet z_listunifiedreceivers failed with code ${err.code}`);
    }
    if (!receivers.sapling && !receivers.orchard) return "unified address has no shielded receiver";
    return null;
  }

  /// Starts a z_sendmany operation and returns its operation id.
  sendMany(
    fromAddress: string,
    payments: Payment[],
    privacyPolicy: "FullPrivacy" | "AllowRevealedRecipients" | "AllowRevealedSenders" = "FullPrivacy",
    minconf: number | null = null
  ): Promise<string> {
    const amounts = payments.map((p) => ({
      address: p.address,
      amount: zatToZec(p.amountZat),
      ...(p.memoHex ? { memo: p.memoHex } : {}),
    }));
    return this.call("z_sendmany", [fromAddress, amounts, minconf, null, privacyPolicy]);
  }

  /// Waits for an async operation and returns its txids.
  async waitForOperation(
    operationId: string,
    { pollMs = 2_000, timeoutMs = 10 * 60_000 }: { pollMs?: number; timeoutMs?: number } = {}
  ): Promise<string[]> {
    const started = Date.now();
    for (;;) {
      const [status] = await this.call<OperationStatus[]>("z_getoperationstatus", [[operationId]]);
      if (!status) throw new Error(`Zallet operation ${operationId} not found`);
      if (status.status === "success") {
        if (status.result?.broadcast === false) {
          throw new Error(`Zallet operation ${operationId} built transactions but did not broadcast them`);
        }
        const txids = status.result?.txids ?? (status.result?.txid ? [status.result.txid] : []);
        if (txids.length === 0) throw new Error(`Zallet operation ${operationId} succeeded without txids`);
        return txids;
      }
      if (status.status === "failed" || status.status === "cancelled") {
        throw new ZalletOperationFailedError(
          operationId,
          status.status,
          `Zallet operation ${operationId} ${status.status}: ${status.error?.message ?? "no message"}`
        );
      }
      if (Date.now() - started > timeoutMs) throw new Error(`Zallet operation ${operationId} still ${status.status}`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
