// Raised after a successful move-to-delayed; the wiring layer MUST catch this and re-throw BullMQ's WaitingChildrenError — BullMQ checks by instanceof, and that's the only exception the worker silently swallows.
export class CrossZctrlHandoff extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrossZctrlHandoff';
  }
}

export class DeviceLockUnavailable extends Error {
  constructor(
    readonly lockKey: string,
    readonly holderInfo: Record<string, string> | null = null,
  ) {
    super(`${lockKey} is locked by another job`);
    this.name = 'DeviceLockUnavailable';
  }
}
