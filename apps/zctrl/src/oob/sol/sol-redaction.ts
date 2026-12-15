import { REDACTED, redactSecretText } from '@repo/utils';

// short console-only spellings; `pass` takes `=` only so `PASS: disk_check` status output survives
const SHORT_SECRET_ASSIGNMENT_RE = /(?<![\w.-])(-{0,2}(?:(?:pw|pwd)\s*[=:]|pass\s*=)\s*)("[^"]*"|'[^']*'|\S+)/gi;
const KICKSTART_ROOTPW_RE = /\b(rootpw(?:\s+--\w+)*\s+)(?!--)\S+/gi;
const CRYPT_HASH_RE = /\$(?:1|2[aby]|5|6|y|7|argon2(?:id|i|d))\$[\w./$=,+-]{16,}/g;
const PASSWD_STATUS_RE = /^passwd: [a-z ]+ (?:successfully|changed|error)\.?$/i;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
// a lost END marker must not blank the rest of the console
const PEM_MAX_LINES = 128;

export function redactConsoleLine(line: string): string {
  if (PASSWD_STATUS_RE.test(line.trim())) {
    return line;
  }
  return redactSecretText(line.replace(KICKSTART_ROOTPW_RE, `$1${REDACTED}`))
    .replace(SHORT_SECRET_ASSIGNMENT_RE, `$1${REDACTED}`)
    .replace(CRYPT_HASH_RE, REDACTED);
}

export interface ConsoleRedactor {
  redact(line: string): string;
}

export function createConsoleRedactor(): ConsoleRedactor {
  let pemLinesLeft = 0;
  return {
    redact(line: string): string {
      if (pemLinesLeft > 0) {
        pemLinesLeft = PEM_END_RE.test(line) ? 0 : pemLinesLeft - 1;
        return REDACTED;
      }
      if (PEM_BEGIN_RE.test(line)) {
        pemLinesLeft = PEM_END_RE.test(line) ? 0 : PEM_MAX_LINES;
        return REDACTED;
      }
      return redactConsoleLine(line);
    },
  };
}
