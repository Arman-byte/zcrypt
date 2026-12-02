import { DEFAULT_SHIELD_FEE_ZAT, NearRoute } from "./near_route";
import { splPoolAssetPda } from "../scripts/join_split";
import { createPublicKey } from "crypto";
import { VaultOpDecoys, liquidityVaultIds } from "./vault_decoys";
import { rawX25519Pubkey } from "../scripts/stealth";
import { intentKeyFromRaw } from "./solana";
import { randomBytes } from "crypto";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "fs";
import * as http from "http";
import * as path from "path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { AssetDecoys, CoverAsset, DEFAULT_USER_RESERVE_BPS, coverSizesFor, largestCommonSize, relayerProgram } from "./asset_decoys";
import { commonSizeAtLeast } from "../scripts/common_sizes";
import { AssetLeafIndexer, MAX_PAGE_BYTES } from "./leaf_indexer";
import { createLeafIndexerServer } from "./leaf_indexer_server";
import { OHTTP_GATEWAY_PATH, OHTTP_KEYS_PATH, createOhttpGateway, deriveGatewayKeyConfig, upstreamTimeoutFor } from "./ohttp_gateway";
import { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST } from "./ohttp_targets";
import { readPublicStatus } from "./public_status";
import { Relayer } from "./relayer";
import { AnonymousRelayerApi, createAnonymousRelayerServer } from "./relayer_server";
import { PowPolicy } from "./request_pow";
import { poolAssetIds } from "../scripts/sol_pool";
import { describeNetSteps, resolveNetSteps } from "./net_steps";
import { VaultCover } from "./vault_cover";
import { closeDueWindows, closingState } from "./vault_boundary";
import { provingLanes, reportProvingLoad } from "./proving_load";
import { VaultChain } from "./vault_chain";

/// Constant-rate submission's defaults.
const DEFAULT_OPS_PER_WINDOW = 2;
const DEFAULT_WINDOW_MS = 60_000;

export { INDEXER_TARGET_HOST, RELAYER_TARGET_HOST };

export interface ServeOptions {
  relayer: AnonymousRelayerApi;
  indexer: AssetLeafIndexer;
  bindAddress?: string;
  allowPublicBind?: boolean;
  relayerPort?: number;
  indexerPort?: number;
  /// Omit to run without the gateway (an onion-only deployment).
  gateway?: { port: number; secret: Uint8Array; keyId?: number; upstreamTimeoutMs?: number };
  pow?: PowPolicy;
  allowedOrigin?: string;
  indexerCacheSeconds?: number;
  federationStatus?: () => unknown | null;
  near?: NearRoute;
  log?: (message: string) => void;
}

export interface ServeStack {
  relayer: http.Server;
  indexer: http.Server;
  gateway?: http.Server;
  /// The port each server actually listened on (port 0 picks a free one).
  ports: { relayer: number; indexer: number; gateway?: number };
  /// The gateway's `application/ohttp-keys` document, which clients pin.
  publishedKeys?: Uint8Array;
  close(): Promise<void>;
}

function isLoopback(address: string): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "localhost";
}

function listen(server: http.Server, port: number, address: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, address, () => resolve((server.address() as { port: number }).port));
  });
}

/// Starts the public side.
export async function serve(options: ServeOptions): Promise<ServeStack> {
  const bindAddress = options.bindAddress ?? "127.0.0.1";
  if (!isLoopback(bindAddress) && !options.allowPublicBind) {
    throw new Error(
      `refusing to bind ${bindAddress}: these servers have no authentication and expect an OHTTP relay or ` +
        "an onion service in front of them. Set ALLOW_PUBLIC_BIND=1 if something else fronts them."
    );
  }
  const log = options.log;

  const indexerServer = createLeafIndexerServer(options.indexer, {
    log,
    allowedOrigin: options.allowedOrigin,
    cacheSeconds: options.indexerCacheSeconds,
  });
  const relayerServer = createAnonymousRelayerServer(options.relayer, {
    log,
    allowedOrigin: options.allowedOrigin,
    pow: options.pow,
    federationStatus: options.federationStatus,
    near: options.near,
  });
  const indexerPort = await listen(indexerServer, options.indexerPort ?? 8082, bindAddress);
  const relayerPort = await listen(relayerServer, options.relayerPort ?? 8081, bindAddress);

  let gatewayServer: http.Server | undefined;
  let gatewayPort: number | undefined;
  let publishedKeys: Uint8Array | undefined;
  if (options.gateway) {
    const keyConfig = await deriveGatewayKeyConfig(options.gateway.secret, options.gateway.keyId ?? 1);
    gatewayServer = await createOhttpGateway({
      keyConfig,
      targets: {
        [RELAYER_TARGET_HOST]: `http://127.0.0.1:${relayerPort}`,
        [INDEXER_TARGET_HOST]: `http://127.0.0.1:${indexerPort}`,
      },
      maxMessageBytes: MAX_PAGE_BYTES,
      upstreamTimeoutMs: options.gateway.upstreamTimeoutMs,
      log,
    });
    gatewayPort = await listen(gatewayServer, options.gateway.port, bindAddress);
    publishedKeys = await fetchPublishedKeys(bindAddress, gatewayPort);
  }

  return {
    relayer: relayerServer,
    indexer: indexerServer,
    gateway: gatewayServer,
    ports: { relayer: relayerPort, indexer: indexerPort, gateway: gatewayPort },
    publishedKeys,
    close: async () => {
      await Promise.all(
        [relayerServer, indexerServer, gatewayServer].map(
          (server) => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
        )
      );
    },
  };
}

async function fetchPublishedKeys(bindAddress: string, port: number): Promise<Uint8Array> {
  const host = bindAddress === "0.0.0.0" || bindAddress === "::" ? "127.0.0.1" : bindAddress;
  const response = await fetch(`http://${host}:${port}${OHTTP_KEYS_PATH}`);
  if (!response.ok) throw new Error(`the gateway didn't publish its keys (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`missing environment variable ${name}`);
  return value;
}

function envNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got "${value}"`);
  return parsed;
}

/// A comma-separated list of asset ids, e.g. "40,41". Empty means none.
function envIds(name: string): number[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      if (!/^\d{1,3}$/.test(part) || Number(part) > 255) throw new Error(`${name} must be asset ids 0-255, got "${part}"`);
      return Number(part);
    });
}

function envAmountsById(name: string): Map<number, bigint> {
  const raw = process.env[name];
  const amounts = new Map<number, bigint>();
  if (raw === undefined || raw.trim() === "") return amounts;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be JSON like {"40":"100000"}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${name} must be a JSON object`);
  for (const [id, amount] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\d+$/.test(id)) throw new Error(`${name}: "${id}" is not an asset id`);
    if (typeof amount !== "string" || !/^\d+$/.test(amount)) throw new Error(`${name}: asset ${id} needs a whole number as a string`);
    amounts.set(Number(id), BigInt(amount));
  }
  return amounts;
}

/// Cover for the asset windows, where the operator has budgeted for it (asset_decoys.ts).
async function startAssetCover(args: {
  connection: Connection;
  relayer: Relayer;
  relayerKey: Keypair;
  assetIds: number[];
  submission: { assets: number[]; opsPerWindow: number; windowMs: number };
  minFee: (id: number) => bigint;
  assetIndexer: AssetLeafIndexer;
  log: (message: string) => void;
}): Promise<number[]> {
  const { connection, relayer, relayerKey, submission, minFee, log } = args;
  const budgets = envAmountsById("RELAYER_COVER_PER_HOUR");
  const assetIds = args.assetIds.filter((id) => submission.assets.includes(id));
  const sizes = await coverSizesFor(relayerProgram(connection, relayerKey), assetIds);
  const assets: CoverAsset[] = [];
  for (const assetId of assetIds) {
    const known = sizes.get(assetId);
    const budget = budgets.get(assetId);
    if (typeof known === "string" || !known) {
      log(`WARNING: asset ${assetId} has no cover — ${known ?? "unknown asset"} — so an exit on it is alone in its window`);
    } else if (!budget) {
      log(`WARNING: asset ${assetId} (${known.label}) has no cover budget (RELAYER_COVER_PER_HOUR) — an exit on it is alone in its window`);
    } else {
      assets.push({ assetId, sizes: known.sizes, coverPerHour: budget });
    }
  }
  if (assets.length === 0) return [];

  const decoys = AssetDecoys.create({
    connection,
    wallet: relayerKey,
    leaves: args.assetIndexer,
    assets,
    fee: minFee,
    windowMs: submission.windowMs,
    userReserveBps: envNumber("RELAYER_USER_RESERVE_BPS", DEFAULT_USER_RESERVE_BPS),
    log,
  });
  relayer.attachAssetDecoys(decoys);

  const multiple = envNumber("RELAYER_COVER_NOTE_MULTIPLE", 4);
  const notes = envNumber("RELAYER_COVER_FLOAT_NOTES", submission.opsPerWindow * 2 * multiple);
  const maintain = async () => {
    for (const asset of assets) {
      const noteValue = largestCommonSize(asset.sizes);
      await decoys.maintain(asset.assetId, { notes, noteValue }).catch((err) => {
        log(`asset ${asset.assetId}: cover float upkeep failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      const status = await decoys.floatStatus(asset.assetId).catch(() => null);
      if (status && status.notes < submission.opsPerWindow) {
        log(
          `WARNING: asset ${asset.assetId} has ${status.notes} cover note(s) for windows of ${submission.opsPerWindow} — ` +
            `fund the relayer's token account for it, or its windows will go out short`
        );
      }
    }
  };
  await maintain();
  log(
    `cover float notes: ${assets.map((a) => `asset ${a.assetId} = ${largestCommonSize(a.sizes)}`).join(", ")} ` +
      `— use these as run.ts's COVER_RETURN_UNITS`
  );
  setInterval(() => void maintain(), submission.windowMs * 10).unref();
  log(
    `asset cover on ${assets.map((a) => `${a.assetId} (${a.coverPerHour}/h)`).join(", ")} — ` +
      "each cover's value lands in the federation's account and comes back in fixed units when run.ts has " +
      "COVER_RETURN_TO set to this relayer (cover_return.ts)"
  );
  return assets.map((a) => a.assetId);
}

async function startNetRounding(args: {
  connection: Connection;
  relayer: Relayer;
  relayerKey: Keypair;
  vaultOps: { operator: Keypair; intentKey: import("crypto").KeyObject } | undefined;
  /// The vaults the relayer runs vault-operation windows for.
  vaultIds: number[];
  assetIds: number[];
  assetIndexer: AssetLeafIndexer;
  log: (message: string) => void;
}): Promise<() => Promise<void>> {
  const { connection, relayer, relayerKey, vaultOps, log } = args;
  const program = relayerProgram(connection, relayerKey);
  const steps = await resolveNetSteps(program, args.assetIds, process.env.VAULT_NET_STEP);
  if (steps.size === 0) {
    if (args.vaultIds.length > 0) log("WARNING: vault nets are published exact (VAULT_NET_STEP) — a lone depositor's net is their amount");
    return async () => undefined;
  }
  if (!vaultOps || args.vaultIds.length === 0) {
    if ((await liquidityVaultIds(connection, program.programId)).length > 0) {
      log(
        `WARNING: rounded nets are set (${describeNetSteps(steps)}) but this relayer runs no vault windows ` +
          "(vault operations off, or RELAYER_OPS_PER_WINDOW=0) — nobody seals those vaults' windows and run.ts waits " +
          "for this process to. Turn them on, or set VAULT_NET_STEP=off in both processes to publish nets exact"
      );
    }
    return async () => undefined;
  }

  const chain = new VaultChain(connection, program, vaultOps.operator, vaultOps.intentKey);
  const vaults = (await chain.liquidityVaults())
    .filter((vault) => args.vaultIds.includes(vault.vaultId) && steps.has(vault.assetId))
    .map((vault) => ({ vaultId: vault.vaultId, assetId: vault.assetId, step: steps.get(vault.assetId)! }));
  if (vaults.length === 0) return async () => undefined;

  const cover = new VaultCover({
    program,
    wallet: relayerKey,
    operator: vaultOps.operator.publicKey,
    compliancePublicKey: rawX25519Pubkey(createPublicKey(vaultOps.intentKey)),
    leaves: args.assetIndexer,
    vaults,
    carryFile: env("RELAYER_ROUNDING_CARRY_FILE", "relayer-rounding-carry.json"),
    log,
  });
  const windowMs = envNumber("VAULT_WINDOW_MS", 60_000);

  const floatSizes = await coverSizesFor(program, [...new Set(vaults.map((v) => v.assetId))]);
  const sizesOf = (assetId: number) => {
    const known = floatSizes.get(assetId);
    return known && typeof known !== "string" ? known.sizes : [];
  };
  const upkeep = async () => {
    for (const assetId of new Set(vaults.map((v) => v.assetId))) {
      const onAsset = vaults.filter((v) => v.assetId === assetId);
      const step = onAsset.reduce((max, v) => (v.step > max ? v.step : max), 0n);
      await cover.maintain(assetId, { minValue: 6n * step * BigInt(onAsset.length), noteValue: commonSizeAtLeast(sizesOf(assetId), 4n * step) }).catch((err) => {
        log(`asset ${assetId}: rounding float upkeep failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  };
  await upkeep();
  const upkeepTimer = setInterval(() => void upkeep(), windowMs * 10);

  const state = closingState();
  const closeTimer = setInterval(() => {
    void closeDueWindows({ relayer, chain, cover, windowMs, now: Date.now, log, state }).catch((err) =>
      log(`vault boundary: ${err instanceof Error ? err.message : String(err)}`)
    );
  }, 2_000);
  log(
    `rounding vault nets (${vaults.map((v) => `vault ${v.vaultId} to ${v.step}`).join(", ")}) and sealing their ` +
      `${windowMs}ms windows — a window the float can't round is sealed on time with its net exact, logged as a WARNING`
  );
  return async () => {
    clearInterval(upkeepTimer);
    clearInterval(closeTimer);
    await Promise.all(state.assetQueues.values());
  };
}

function readOrCreateGatewaySecret(file: string, log: (message: string) => void): Uint8Array {
  if (!existsSync(file)) {
    const secret = randomBytes(32);
    writeFileSync(file, secret.toString("hex") + "\n", { mode: 0o600 });
    log(`wrote a new OHTTP gateway secret to ${file} — back it up; losing it changes the key clients have pinned`);
    return new Uint8Array(secret);
  }
  const hex = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${file} must hold 32 bytes as hex`);
  if ((statSync(file).mode & 0o077) !== 0) {
    chmodSync(file, 0o600);
    log(`tightened permissions on ${file} to 0600`);
  }
  return new Uint8Array(Buffer.from(hex, "hex"));
}

/// ZEC on Solana mainnet — what 1Click delivers and the pool's ZEC asset holds.
const MAINNET_ZEC_MINT = "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS";

async function main(): Promise<void> {
  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  const connection = new Connection(env("SOLANA_RPC_URL"), "confirmed");
  const relayerKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env("RELAYER_KEYPAIR"), "utf8"))));

  const minFees = envAmountsById("RELAYER_MIN_FEE");
  const minFee = (assetId: number): bigint => minFees.get(assetId) ?? 0n;
  if (minFees.size === 0) log("WARNING: no relayer minimum fees set (RELAYER_MIN_FEE) — it relays for free");

  // Constant-rate submission, **on unless it is switched off**.
  const opsPerWindow = envNumber("RELAYER_OPS_PER_WINDOW", DEFAULT_OPS_PER_WINDOW);
  const windowMs = envNumber("RELAYER_WINDOW_MS", DEFAULT_WINDOW_MS);
  const programId = new PublicKey(
    JSON.parse(readFileSync(path.join(__dirname, "..", "target", "idl", "sol_zcash_bridge.json"), "utf8")).address
  );
  const configuredAssets = envIds("RELAYER_ASSETS");
  const assetIds = await poolAssetIds(connection, programId);
  const windowAssets = configuredAssets.length > 0 ? configuredAssets : assetIds;
  const submission =
    opsPerWindow > 0 && windowAssets.length > 0 ? { assets: windowAssets, opsPerWindow, windowMs, log } : undefined;
  if (!submission) {
    log(
      opsPerWindow > 0
        ? "WARNING: constant-rate submission off — the program has no assets to run a window for yet"
        : "WARNING: constant-rate submission switched off (RELAYER_OPS_PER_WINDOW=0) — every operation is sent as it " +
            "arrives, so the chain carries each user's timing even though it hides their action"
    );
  }

  const vaultOperatorPath = process.env.VAULT_OPERATOR_KEYPAIR ?? process.env.FEDERATION_KEYPAIR;
  const intentKeyHex = process.env.FEDERATION_COMPLIANCE_PRIVATE_KEY_HEX;
  const vaultOps =
    vaultOperatorPath && intentKeyHex
      ? {
          operator: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(vaultOperatorPath, "utf8")))),
          intentKey: intentKeyFromRaw(Buffer.from(intentKeyHex, "hex")),
        }
      : undefined;
  if (!vaultOps) log("vault operations off: set FEDERATION_KEYPAIR and FEDERATION_COMPLIANCE_PRIVATE_KEY_HEX to carry them");
  // The same rate as the assets', a window per vault, filled with decoys.
  const vaultIds = vaultOps && opsPerWindow > 0 ? await liquidityVaultIds(connection, programId) : [];
  const vaultOpsWithRate = vaultOps
    ? {
        ...vaultOps,
        submission:
          vaultIds.length > 0
            ? {
                vaults: vaultIds,
                opsPerWindow,
                windowMs,
                log,
                decoys: VaultOpDecoys.create({
                  connection,
                  submitter: vaultOps.operator.publicKey,
                  intentPubkeyRaw: rawX25519Pubkey(createPublicKey(vaultOps.intentKey)),
                }),
              }
            : undefined,
      }
    : undefined;
  if (vaultOps && !vaultOpsWithRate?.submission) {
    log("WARNING: vault operations are sent as they arrive — no vault has a constant-rate window (none exist yet, or RELAYER_OPS_PER_WINDOW=0)");
  }
  const relayer = Relayer.create({ connection, wallet: relayerKey, minFee, submission, vaultOps: vaultOpsWithRate });
  const assetIndexer = new AssetLeafIndexer(connection, programId, {
    refreshIntervalMs: envNumber("INDEXER_REFRESH_MS", 10_000),
    storeDir: env("LEAF_INDEX_DIR", "leaf-index"),
    log,
  });

  const coveredAssets = submission
    ? await startAssetCover({ connection, relayer, relayerKey, assetIds, submission, minFee, assetIndexer, log })
    : [];
  // Before the windows start, so the first boundary is already rounded.
  const stopRounding = await startNetRounding({
    connection,
    relayer,
    relayerKey,
    vaultOps,
    vaultIds: vaultOpsWithRate?.submission ? vaultIds : [],
    assetIds,
    assetIndexer,
    log,
  });
  if (submission) {
    await reportProvingLoad({
      lanes: provingLanes({
        coveredAssets,
        vaults: vaultOpsWithRate?.submission ? vaultIds : [],
        opsPerWindow,
        windowMs,
      }),
      log,
    });
    relayer.startSubmitting();
    const lanes = submission.assets.length + (vaultOpsWithRate?.submission ? vaultIds.length : 0);
    const perDay = Math.round(((submission.opsPerWindow * 86_400_000) / submission.windowMs) * lanes);
    log(
      `submitting ${submission.opsPerWindow} operation(s) per ${submission.windowMs}ms window on asset(s) ` +
        `${submission.assets.join(", ")}${vaultIds.length > 0 ? ` and vault(s) ${vaultIds.join(", ")}` : ""} — ` +
        `up to ${perDay} operations a day if nobody uses it`
    );
  }

  const pow: PowPolicy = {
    difficultyBits: envNumber("POW_DIFFICULTY_BITS", 0),
    bucketSeconds: envNumber("POW_BUCKET_SECONDS", 60),
  };
  if (pow.difficultyBits === 0) {
    log("WARNING: proof of work off (POW_DIFFICULTY_BITS=0) — nothing but the relayer's own checks bounds request volume");
  }

  const statusFile = env("FEDERATION_STATUS_FILE", "federation-status.json");
  const statusMaxAgeSeconds = envNumber("STATUS_MAX_AGE_SECONDS", 120);
  const federationStatus = () => readPublicStatus(statusFile, { maxAgeSeconds: statusMaxAgeSeconds, nowSeconds: Math.floor(Date.now() / 1000) });
  if (federationStatus() === null) {
    log(`WARNING: no fresh federation status at ${path.resolve(statusFile)} — /v1/info will omit the federation's fees and deposit address until run.ts writes one`);
  }

  let near: NearRoute | undefined;
  if ((process.env.NEAR_ROUTE ?? "off").toLowerCase() === "on") {
    const zecMint = new PublicKey(env("ZEC_MINT", MAINNET_ZEC_MINT));
    const program = relayerProgram(connection, relayerKey) as any;
    let zecAssetId: number | undefined;
    for (const assetId of assetIds) {
      const asset = await program.account.splPoolAsset.fetch(splPoolAssetPda(programId, assetId));
      if (asset.mint.equals(zecMint)) zecAssetId = assetId;
    }
    if (zecAssetId === undefined) throw new Error(`NEAR_ROUTE=on but the program has no pool asset for ZEC (${zecMint.toBase58()})`);
    near = new NearRoute({
      connection,
      wallet: relayerKey,
      programId,
      zecMint,
      zecAssetId,
      shieldFeeZat: BigInt(env("NEAR_SHIELD_FEE_ZAT", DEFAULT_SHIELD_FEE_ZAT.toString())),
      apiKey: process.env.ONE_CLICK_API_KEY || undefined,
      // Only the playground points this elsewhere (scripts/fake_one_click.ts).
      oneClickUrl: process.env.ONE_CLICK_URL || undefined,
      lookupTableFile: env("NEAR_LOOKUP_TABLE_FILE", "near-lookup-table.json"),
    });
    await near.ensureFeeAccount();
    await near.ensureLookupTable();
    if (!process.env.ONE_CLICK_API_KEY) log("WARNING: NEAR route without ONE_CLICK_API_KEY — 1Click adds its unauthenticated fee");
    log(`NEAR route on: shield fee ${near.shieldFeeZat} zat to ${near.feeAccount.toBase58()}; exits quoted, paid by the stealth wallets`);
  }

  const gatewayOff = (process.env.OHTTP_GATEWAY ?? "on").toLowerCase() === "off";
  const stack = await serve({
    relayer,
    indexer: assetIndexer,
    bindAddress: env("BIND_ADDRESS", "127.0.0.1"),
    allowPublicBind: process.env.ALLOW_PUBLIC_BIND === "1",
    relayerPort: envNumber("RELAYER_PORT", 8081),
    indexerPort: envNumber("INDEXER_PORT", 8082),
    gateway: gatewayOff
      ? undefined
      : {
          port: envNumber("OHTTP_GATEWAY_PORT", 8083),
          secret: readOrCreateGatewaySecret(env("OHTTP_SECRET_FILE", "ohttp-gateway-secret.hex"), log),
          keyId: envNumber("OHTTP_KEY_ID", 1),
          upstreamTimeoutMs: upstreamTimeoutFor(Math.max(windowMs, envNumber("VAULT_WINDOW_MS", 60_000))),
        },
    pow,
    allowedOrigin: process.env.ALLOWED_ORIGIN,
    indexerCacheSeconds: envNumber("INDEXER_CACHE_SECONDS", 10),
    federationStatus,
    near,
    log,
  });

  log(`relayer on ${stack.ports.relayer} (program ${programId.toBase58()}, relayer key ${relayerKey.publicKey.toBase58()})`);
  log(`leaf indexer on ${stack.ports.indexer}`);
  if (stack.ports.gateway !== undefined) {
    log(`OHTTP gateway on ${stack.ports.gateway}${OHTTP_GATEWAY_PATH}, keys at ${OHTTP_KEYS_PATH}`);
    log(`pin these keys in the app: VITE_OHTTP_KEYS=${Buffer.from(stack.publishedKeys!).toString("hex")}`);
    log("and point it at the independent relay: VITE_OHTTP_RELAY_URL=https://<the relay>");
    log(`inner request hosts: https://${RELAYER_TARGET_HOST}/v1/... and https://${INDEXER_TARGET_HOST}/v1/...`);
  }
  log("the relay in front of the gateway must be run by someone else — a relay the federation runs sees both ends");

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      log(`${signal}: closing`);
      relayer.stopSubmitting();
      stopRounding()
        .then(() => relayer.runSubmissionWindow())
        .catch((err) => log(`the last window failed: ${err instanceof Error ? err.message : String(err)}`))
        .then(() => stack.close())
        .then(() => process.exit(0));
    });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
