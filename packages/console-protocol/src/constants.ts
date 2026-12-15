// Maximum PTY geometry dimension for cols/rows. The hub edge schema consumes
// the @repo/utils twin of this constant.
export const MAX_CONSOLE_DIMENSION = 0xffff;

// Back-pressure: the producer pauses its PTY once this many bytes are unacknowledged.
export const HIGH_WATERMARK_BYTES = 500_000;

// Back-pressure: the producer resumes its PTY once unacknowledged bytes drop to this level.
export const RESUME_WATERMARK_BYTES = 125_000;

// Seconds without DATA in either direction before the session closes.
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 900;

// Hard ceiling in seconds on total session duration regardless of activity.
export const DEFAULT_MAX_LIFETIME_SECONDS = 4 * 60 * 60;

// How long the relay keeps a session alive after its last browser detaches (page refresh survives).
export const DEFAULT_BROWSER_GRACE_MS = 45_000;

// Operators may tune the grace window, but only within this band.
export const MIN_BROWSER_GRACE_MS = 30_000;
export const MAX_BROWSER_GRACE_MS = 60_000;
