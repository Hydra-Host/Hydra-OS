const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_MAX_KEYS = 256;
const DEFAULT_MAX_LINES = 20;

// One line per key per interval, carrying the count of the lines it held back, and at most `maxLines` lines per
// interval over all keys, so a flood of dropped packets cannot fill the log whatever values its keys take.
export class RateLimitedLog {
  private readonly keys = new Map<string, { nextAtMs: number; held: number }>();
  private windowEndMs = 0;
  private windowLines = 0;
  private heldByCap = 0;

  constructor(
    private readonly emit: (message: string) => void,
    private readonly nowMs: () => number,
    private readonly intervalMs = DEFAULT_INTERVAL_MS,
    private readonly maxKeys = DEFAULT_MAX_KEYS,
    private readonly maxLines = DEFAULT_MAX_LINES,
  ) {}

  log(key: string, message: string): void {
    const now = this.nowMs();
    if (now >= this.windowEndMs) {
      this.windowEndMs = now + this.intervalMs;
      this.windowLines = 0;
    }
    const entry = this.keys.get(key);
    if (entry !== undefined && entry.nextAtMs > now) {
      entry.held += 1;
      return;
    }
    if (this.windowLines >= this.maxLines) {
      this.heldByCap += 1;
      return;
    }
    const held = entry?.held ?? 0;
    this.keys.delete(key);
    if (this.keys.size >= this.maxKeys) this.evictExpired(now);
    this.keys.set(key, { nextAtMs: now + this.intervalMs, held: 0 });
    this.windowLines += 1;
    const notes = [
      held > 0 ? `${held} similar held back` : '',
      this.heldByCap > 0 ? `${this.heldByCap} from other senders held back` : '',
    ].filter((note) => note !== '');
    this.heldByCap = 0;
    this.emit(notes.length > 0 ? `${message} (${notes.join(', ')})` : message);
  }

  private evictExpired(now: number): void {
    for (const [key, entry] of this.keys) if (entry.nextAtMs <= now) this.keys.delete(key);
    if (this.keys.size >= this.maxKeys) this.keys.clear();
  }
}
