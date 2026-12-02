// How many confirmations a deposit needs before it is funded or refunded.

export const PRE_NU7_BLOCK_SECONDS = 75;
export const NU7_BLOCK_SECONDS = 25;

export interface BlockSchedule {
  nu7ActivationHeight: number | null;
}

/// The target spacing of the block at `height`.
export function blockSecondsAt(height: number, schedule: BlockSchedule): number {
  return schedule.nu7ActivationHeight !== null && height >= schedule.nu7ActivationHeight
    ? NU7_BLOCK_SECONDS
    : PRE_NU7_BLOCK_SECONDS;
}

export interface ConfirmationRule {
  /// Confirmations a deposit needs now.
  confirmations: number;
  /// The spacing they are counted in, for the app's time estimate.
  blockSeconds: number;
}

export function confirmationRule(pre75sBlocks: number, tipHeight: number | null, schedule: BlockSchedule): ConfirmationRule {
  if (!Number.isInteger(pre75sBlocks) || pre75sBlocks < 1) throw new Error("MIN_CONFIRMATIONS must be a whole number of blocks, at least 1");
  const blockSeconds =
    schedule.nu7ActivationHeight === null
      ? PRE_NU7_BLOCK_SECONDS
      : tipHeight === null
        ? NU7_BLOCK_SECONDS
        : blockSecondsAt(tipHeight + 1, schedule);
  return { confirmations: Math.ceil((pre75sBlocks * PRE_NU7_BLOCK_SECONDS) / blockSeconds), blockSeconds };
}
