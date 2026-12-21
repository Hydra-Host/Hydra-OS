export interface RefusalReportLimits {
  windowMs: number;
  perKey: number;
  total: number;
}

export const DEFAULT_REFUSAL_REPORT_LIMITS: RefusalReportLimits = { windowMs: 60_000, perKey: 5, total: 100 };

/** Caps what a flood of refused sign-ups can write. The total cap also bounds the key map, since the caller controls the keys. */
export class RefusalReportLimiter {
  private windowStart = 0;
  private admitted = 0;
  private suppressed = 0;
  private readonly perKey = new Map<string, number>();

  constructor(
    private readonly limits: RefusalReportLimits = DEFAULT_REFUSAL_REPORT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /** The number of reports dropped since the last admitted one, or `null` when this report is dropped too. */
  admit(key: string): number | null {
    const now = this.now();
    if (now - this.windowStart >= this.limits.windowMs) {
      this.windowStart = now;
      this.admitted = 0;
      this.perKey.clear();
    }
    const seen = this.perKey.get(key) ?? 0;
    if (this.admitted >= this.limits.total || seen >= this.limits.perKey) {
      this.suppressed += 1;
      return null;
    }
    this.perKey.set(key, seen + 1);
    this.admitted += 1;
    const dropped = this.suppressed;
    this.suppressed = 0;
    return dropped;
  }
}
