// C0 and C1 controls (DEL and NEL included) and the Unicode line and paragraph separators.
const LOG_UNSAFE_CHARS = /[\p{Cc}\u2028\u2029]/gu;

/** Strip control and line-separator characters so a value cannot forge or split a log line, or mask each with `replacement`. */
export function sanitizeForLog(value: string, replacement = ''): string {
  return value.replace(LOG_UNSAFE_CHARS, replacement);
}
