import { FederationState } from "./state";
import { VaultOpToNet, netWindow } from "./vault_netting";

export interface VaultView {
  vaultId: number;
  /// The pool asset the vault draws on — what its rounding step is in.
  assetId: number;
  totalShares: bigint;
  deployed: bigint;
  pendingOps: number;
  sealed: boolean;
  /// Sealed with its net applied, waiting for the move and the mark.
  netted: boolean;
  window: number;
  hasPosition: boolean;
  undeployed: bigint;
  owedToPool: bigint;
  /// When the vault was last marked — every boundary marks it.
  valuedAtMs: number;
}

export interface OpenVaultOp {
  id: string;
  payer: string;
  op?: VaultOpToNet;
  problem?: string;
}

/// What the chain side has to provide.
export interface VaultActions {
  liquidityVaults(): Promise<VaultView[]>;
  openVaultOps(vaultId: number): Promise<OpenVaultOp[]>;
  sealVaultWindow(vaultId: number): Promise<string>;
  /// Closes the records, in as many transactions as it takes.
  closeVaultOps(vaultId: number, ops: OpenVaultOp[]): Promise<string[]>;
  /// Applies the window's net. The window stays sealed until the mark.
  netVault(vaultId: number, netValue: bigint, netShares: bigint): Promise<string>;
  rebalanceVault(vaultId: number): Promise<string[]>;
  /// Prices the vault and reopens a netted window.
  markVault(vaultId: number): Promise<string>;
  /// Sends the protocol's accrued fees to the treasury, once the window is open again.
  claimProtocolFees?(vaultId: number): Promise<string | null>;
}

export interface VaultWindowDeps {
  vaults: VaultActions;
  state: FederationState;
  /// How often each vault's window closes.
  windowMs: number;
  now: () => number;
  log?: (message: string) => void;
  relayerSeals?: boolean | ((vault: VaultView) => boolean);
}

const OVERDUE_WINDOWS = 3;

/// One pass over every vault.
export async function runVaultWindows(deps: VaultWindowDeps): Promise<void> {
  for (const vault of await deps.vaults.liquidityVaults()) {
    try {
      await runVault(deps, vault);
    } catch (err) {
      deps.log?.(`vault ${vault.vaultId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function runVault(deps: VaultWindowDeps, vault: VaultView): Promise<void> {
  const { vaults, state, log } = deps;
  // Nets saved for windows the chain has already moved past are finished.
  state.dropVaultNetsBefore(vault.vaultId, vault.window);

  let current = vault;
  const relayerSeals = typeof deps.relayerSeals === "function" ? deps.relayerSeals(vault) : !!deps.relayerSeals;
  const age = deps.now() - current.valuedAtMs;
  if (!current.sealed && relayerSeals && age >= OVERDUE_WINDOWS * deps.windowMs) {
    log?.(
      `WARNING vault ${current.vaultId}: window ${current.window} is ${Math.round(age / 1000)}s old and still open — ` +
        "the relayer seals it (rounded nets); check that serve.ts is running with the same VAULT_NET_STEP"
    );
  }
  if (!current.sealed && !relayerSeals && age >= deps.windowMs) {
    await vaults.sealVaultWindow(current.vaultId);
    current = { ...current, sealed: true, netted: false };
    log?.(`vault ${current.vaultId}: sealed window ${current.window}`);
  }

  if (!current.sealed) return;

  // Net → move → mark, all inside the seal.
  if (!current.netted) {
    const ops = await vaults.openVaultOps(current.vaultId);
    let saved = state.vaultNet(current.vaultId, current.window);
    if (!saved) {
      const unreadable = ops.filter((o) => !o.op);
      if (unreadable.length > 0) {
        // Can't happen through our relayer, which opens every intent before submitting.
        log?.(
          `vault ${current.vaultId}: window ${current.window} NEEDS REVIEW — ${unreadable.length} operation(s) ` +
            `can't be opened: ${unreadable.map((o) => `${o.id} (${o.problem})`).join(", ")}`
        );
        return;
      }
      const net = await netWindow(
        current.vaultId,
        { totalShares: current.totalShares, deployed: current.deployed },
        ops.map((o) => o.op!)
      );
      saved = {
        vaultId: current.vaultId,
        window: current.window,
        netValue: net.netValue.toString(),
        netShares: net.netShares.toString(),
        allocations: net.allocations,
        redemptions: net.redemptions,
      };
      state.recordVaultNet(saved);
    }
    if (ops.length > 0) await vaults.closeVaultOps(current.vaultId, ops);
    await vaults.netVault(current.vaultId, BigInt(saved.netValue), BigInt(saved.netShares));
    state.dropVaultNetsBefore(current.vaultId, current.window + 1);
    log?.(
      `vault ${current.vaultId}: netted window ${current.window} — ${saved.allocations} allocation(s), ` +
        `${saved.redemptions} redemption(s), net ${saved.netValue} value / ${saved.netShares} shares`
    );
  }

  if (current.hasPosition) {
    try {
      const signatures = await vaults.rebalanceVault(current.vaultId);
      if (signatures.length > 0) log?.(`vault ${current.vaultId}: moved the net (${signatures.length} transaction(s))`);
    } catch (err) {
      log?.(`vault ${current.vaultId}: couldn't move the net yet — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await vaults.markVault(current.vaultId);
  if (current.hasPosition && vaults.claimProtocolFees) {
    try {
      const signature = await vaults.claimProtocolFees(current.vaultId);
      if (signature) log?.(`vault ${current.vaultId}: claimed protocol fees to the treasury`);
    } catch (err) {
      // Accrued fees stay accrued, out of the holders' value, until a later claim lands.
      log?.(`vault ${current.vaultId}: couldn't claim protocol fees yet — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function splitForRange(options: {
  looseAsset: bigint;
  looseOther: bigint;
  unitAsset: bigint;
  unitOther: bigint;
  otherValue: (other: bigint) => bigint;
  assetInOther: (asset: bigint) => bigint;
  dustBps?: bigint;
}): { assetToOther: boolean; amount: bigint } | null {
  const { looseAsset, looseOther, unitAsset, unitOther, otherValue, assetInOther } = options;
  const total = looseAsset + otherValue(looseOther);
  if (total === 0n) return null;
  const unitOtherValue = otherValue(unitOther);
  const unitTotal = unitAsset + unitOtherValue;
  if (unitTotal === 0n) return null;
  // The share of value the position wants on the other side, applied to what the vault holds.
  const wantOther = (total * unitOtherValue) / unitTotal;
  const haveOther = otherValue(looseOther);
  const dust = (total * (options.dustBps ?? 10n)) / 10_000n;
  if (wantOther > haveOther + dust) {
    return { assetToOther: true, amount: wantOther - haveOther };
  }
  if (haveOther > wantOther + dust) {
    // The excess, back in the other token's own units.
    return { assetToOther: false, amount: assetInOther(haveOther - wantOther) };
  }
  return null;
}

export function liquidityToReturn(options: {
  owed: bigint;
  looseValue: bigint;
  positionValue: bigint;
  positionLiquidity: bigint;
  marginBps?: bigint;
}): bigint {
  const { owed, looseValue, positionValue, positionLiquidity } = options;
  if (owed <= looseValue || positionValue === 0n) return 0n;
  const shortfall = owed - looseValue;
  const withMargin = (shortfall * (10_000n + (options.marginBps ?? 300n))) / 10_000n;
  const liquidity = (positionLiquidity * withMargin + positionValue - 1n) / positionValue;
  return liquidity > positionLiquidity ? positionLiquidity : liquidity;
}
