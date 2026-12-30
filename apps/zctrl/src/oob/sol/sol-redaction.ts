import { REDACTED, SECRET_ASSIGNMENT_KEY_SOURCE, redactSecretText } from '@repo/utils';

import { processControlChars } from './sol-text.js';

// quoted values run to the closing quote, honour backslash escapes and `'\''`, and run to end of line when it never closes
const DOUBLE_QUOTED = String.raw`"(?:[^"\\]|\\.)*(?:"|$)`;
const SINGLE_QUOTED = String.raw`'(?:[^'\\]|\\.|'\\'')*(?:'|$)`;
const VALUE = `${DOUBLE_QUOTED}|${SINGLE_QUOTED}|\\S+`;

// `redactSecretText` then drops the quotes of the placeholder
const QUOTED_SECRET_ASSIGNMENT_RE = new RegExp(
  `${SECRET_ASSIGNMENT_KEY_SOURCE}(?:${DOUBLE_QUOTED}|${SINGLE_QUOTED})`,
  'gi',
);
// short console-only spellings, with an env-var prefix (`MYSQL_PWD`) and `SSHPASS`; `pass` takes `=` only so `PASS: disk_check` survives
const SHORT_SECRET_ASSIGNMENT_RE = new RegExp(
  `(?<![\\w.-])(-{0,2}(?:[a-z0-9]{1,20}_){0,3}(?:(?:pw|pwd)\\s*[=:]|(?:pass|psk)\\s*=)\\s*|sshpass\\s*=\\s*)(${VALUE})`,
  'gi',
);
const KICKSTART_ROOTPW_RE = /\b(rootpw(?:\s+--\w+)*\s+)(?!--)\S+/gi;
const CRYPT_HASH_RE = /\$(?:1|2[aby]|5|6|y|7|argon2(?:id|i|d))\$[\w./$=,+-]{16,}/g;
const PASSWD_STATUS_RE = /^passwd: [a-z ]+ (?:successfully|changed|error)\.?$/i;

const OPTION_SECRET_RE = new RegExp(
  `(?<![\\w-])(?!--?no[-_])(--?(?:[a-z0-9]{1,16}[-_]){0,4}(?:password|passwd|pass|secret|token|passphrase)(?=\\s)\\s+)(?!-)(?:${VALUE})`,
  'gi',
);
const toolFlagRe = (tools: string, flag: string, flags: string): RegExp =>
  new RegExp(`(?<![\\w-])((?:${tools})(?![\\w-])[^|;&\\n]{0,200}?${flag})(\\s*)(?!-)(?:${VALUE})`, flags);
const TOOL_PASSWORD_FLAG_RE = toolFlagRe('mysql|mysqldump|mysqladmin|mariadb|sshpass|ipmitool|racadm', '\\s-p', 'g');
const IPMITOOL_PASSWORD_FLAG_RE = toolFlagRe('ipmitool', '\\s-P', 'g');
const MYSQLADMIN_PASSWORD_RE = toolFlagRe('mysqladmin', '\\spassword(?=\\s)', 'gi');
// `-u` may close a short-flag group (`-fsSu`) and take its value attached; a quoted credential runs to its closing quote
const CURL_USER_RE = new RegExp(
  `(?<![\\w-])(curl(?![\\w-])[^|;&\\n]{0,200}?\\s(?:-[a-zA-Z]{0,8}u\\s*|--user(?:\\s+|=)))(?:"([^\\s:"]{0,64}:)(?:[^"\\\\]|\\\\.)*("|$)|'([^\\s:']{0,64}:)(?:[^'\\\\]|\\\\.|'\\\\'')*('|$)|([^\\s:"']{0,64}:)\\S+)`,
  'g',
);
function maskCurlUser(
  _match: string,
  head: string,
  doubleUser?: string,
  doubleClose?: string,
  singleUser?: string,
  singleClose?: string,
  bareUser?: string,
): string {
  if (doubleUser !== undefined) {
    return `${head}"${doubleUser}${REDACTED}${doubleClose ?? ''}`;
  }
  if (singleUser !== undefined) {
    return `${head}'${singleUser}${REDACTED}${singleClose ?? ''}`;
  }
  return `${head}${bareUser ?? ''}${REDACTED}`;
}
const PIPED_COMMAND_RE = /(?<![\w-])(echo|printf)(?![\w-])/g;
// the sink is a password tool, or `sudo -S`, which reads its password from stdin; an option before `-S` may take a value
const SUDO_OPTION_VALUE = String.raw`(?:"[^"]{0,64}"|'[^']{0,64}'|[^-\s|"']\S{0,64})`;
const PIPED_SINK_RE = new RegExp(
  `^\\|\\s*(?:(?:sudo\\s+(?:--?[\\w-]+(?:=\\S{1,64})?(?:\\s+${SUDO_OPTION_VALUE})?\\s+){0,3}?)?(?:chpasswd|passwd)(?![\\w-])|sudo\\s+(?:--?[\\w-]+(?:=\\S{1,64})?(?:\\s+${SUDO_OPTION_VALUE})?\\s+){0,4}?(?:-\\w*S\\w*|--stdin)(?=\\s|$))`,
);
const PIPED_ARGS_MAX = 512;
const HERE_STRING_PASSWORD_RE = new RegExp(
  `(?<![\\w-])((?:chpasswd|passwd)(?![\\w-])[^<|\\n]{0,64}<<<\\s*)(${VALUE})`,
  'g',
);
// a debconf selection is `<owner> <question> <type> <value>`; the value of a password or string answer runs to the end
const ANSWER_FILE_RE =
  /(?<![\w-])((?:d-i|[\w.-]{1,40})\s+(?:[\w.-]{1,40}\/){1,4}[\w.-]{0,40}?(?:password|passwd|passphrase|secret|token|psk|wpa|wep)[\w.-]{0,40}\s+(?:password|string)\s+)\S[\s\S]*/i;
const USERNAME_SECRET_RE = new RegExp(
  `(?<![\\w-])(username\\s+\\S{1,64}(?:\\s+privilege\\s+\\d{1,2})?\\s+(?:password|secret)\\s+(?:[0-9]\\s+)?)(?:${VALUE})`,
  'gi',
);
const SWITCH_LEVEL_SECRET_RE = new RegExp(`(?<![\\w-])((?:password|secret)\\s+[0-9]\\s+)(?:${VALUE})`, 'gi');
const ENABLE_SECRET_RE = new RegExp(
  `(?<![\\w-])(enable\\s+(?:secret|password)\\s+(?:level\\s+\\d{1,2}\\s+)?(?:[0-9]\\s+)?)(?:${VALUE})`,
  'gi',
);
const SNMP_COMMUNITY_RE = new RegExp(
  `(?<![\\w-])((?:(?:set\\s+)?snmp(?:-server)?\\s+community|rocommunity6?|rwcommunity6?)\\s+)(?:${VALUE})`,
  'gi',
);
const KEY_STRING_RE = new RegExp(`(?<![\\w-])(key-string\\s+(?:[0-9]\\s+)?)(?:${VALUE})`, 'gi');
const WPA_SECRET_RE = new RegExp(`(?<![\\w-])(wpa-(?:psk|passphrase)(?:\\s+|\\s*=\\s*))(?:${VALUE})`, 'gi');
const GENERATED_PREFIX = String.raw`(?:(?:generated|random|temporary|initial|new)\s+(?:[a-z]{2,12}\s+)?)`;
const OWNER_PREFIX = String.raw`(?:(?:root|admin|user|your|the|my)\s+(?:[a-z]{2,12}\s+)?)`;
// the rest of the line is the answer: a generated or typed password may hold spaces
const ANSWER_REST = String.raw`\S[\s\S]*`;
const GENERATED_PASSWORD_COLON_RE = new RegExp(
  `(?<![\\w-])(${GENERATED_PREFIX}?(?:password|passphrase)\\s+(?:for\\s+[\\w.@/-]{1,64}\\s*)?(?:is\\s*)?[=:]\\s*)(?:${ANSWER_REST})`,
  'gi',
);
const GENERATED_PASSWORD_IS_RE = new RegExp(
  `(?<![\\w-])((?:${GENERATED_PREFIX}|${OWNER_PREFIX})(?:password|passphrase)\\s+(?:for\\s+[\\w.@/-]{1,64}\\s+)?(?:is|set\\s+to)\\s+(?!(?:too|not|invalid|required|incorrect|empty|weak|set|changed|updated|expired|correct|valid|wrong|locked|disabled|stored|saved|hashed|accepted|rejected|being|already|still|now)\\b))(?:${VALUE})`,
  'gi',
);
// an echoed answer on the prompt line itself; prompt verbs, `for <target>` or `set to` keep status lines readable
const PROMPT_VERB = String.raw`(?:enter|retype|re-enter|reenter|verify|confirm|repeat|new|current|old)`;
const PROMPT_ECHO_RE = new RegExp(
  `(?<![\\w-])((?:${PROMPT_VERB}\\s+(?:[\\w-]{1,16}\\s+){0,3}?(?:password|passphrase|passwd)(?:\\s[^:\\n]{0,64})?|(?:password|passphrase|passwd)\\s+(?:for\\s[^:\\n]{0,64}|set\\s+to)):\\s+)(?:${ANSWER_REST})`,
  'gi',
);
// a tail is the known-prefix credential; the minimum lengths keep ids and checksums out
const PREFIXED_TOKEN_RE =
  /(?<![\w-])(?:eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|hvs\.[\w-]{20,}|npm_[A-Za-z0-9]{30,})/g;

const SECRET_PROMPT_RE = /(?:password|passwd|passphrase|secret|token)[^:\n]{0,64}:$/i;
const PROMPT_TAIL_CHARS = 96;
const FIRST_BOOT_BANNER_RE = /(?:set the following\s+['"]?\w+['"]?\s+passwords?|chpasswd(?:\s+list)?\s*:)$/i;
const FIRST_BOOT_USER_LINE_RE = /^(\s*[\w.-]{1,32}:)\S+\s*$/;
const FIRST_BOOT_MAX_LINES = 16;

const PRINTF_FORMAT_RE = /^("(?:[^"\\]|\\.)*"|'[^']*'|\S+)(\s+)(\S[\s\S]*)$/;
const USER_PASSWORD_RE = /^(["']?[\w.@-]{1,64}:)(\S[\s\S]*)$/;
const ECHO_LEADING_FLAGS_RE = /^\s*(?:-[a-zA-Z]+\s+)*/;

function maskCredentialArgument(argument: string): string {
  const quote = argument.startsWith('"') || argument.startsWith("'") ? argument.charAt(0) : '';
  const closing = quote !== '' && argument.length > 1 && argument.endsWith(quote) ? quote : '';
  const userPassword = USER_PASSWORD_RE.exec(argument);
  return userPassword ? `${userPassword[1]}${REDACTED}${closing}` : `${quote}${REDACTED}${closing}`;
}

function maskPipedArguments(command: string, args: string): string {
  const flags = ECHO_LEADING_FLAGS_RE.exec(args)?.[0] ?? '';
  const rest = args.slice(flags.length);
  const body = rest.trimEnd();
  if (body === '') {
    return args;
  }
  const trailing = rest.slice(body.length);
  const format = command === 'printf' ? PRINTF_FORMAT_RE.exec(body) : null;
  if (format && format[1].includes('%')) {
    return `${flags}${format[1]}${format[2]}${REDACTED}${trailing}`;
  }
  return `${flags}${maskCredentialArgument(body)}${trailing}`;
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
// a lost END marker must not blank the rest of the console
const PEM_MAX_LINES = 128;

// the first `|` outside quotes; an unclosed quote falls back to the first raw `|`
function findPipeAfterArguments(line: string, from: number): number {
  const end = Math.min(line.length, from + PIPED_ARGS_MAX);
  let quote = '';
  let rawPipe = -1;
  for (let i = from; i < end; i += 1) {
    const ch = line.charAt(i);
    if (ch === '\n') {
      break;
    }
    if (ch === '|' && rawPipe < 0) {
      rawPipe = i;
    }
    if (quote === '"' && ch === '\\') {
      i += 1;
    } else if (quote !== '') {
      quote = ch === quote ? '' : quote;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '|') {
      return i;
    }
  }
  return rawPipe;
}

function maskPipedPasswords(line: string): string {
  let out = '';
  let cursor = 0;
  let nextPipe = line.indexOf('|');
  for (const match of line.matchAll(PIPED_COMMAND_RE)) {
    const start = match.index + match[0].length;
    if (start < cursor) {
      continue;
    }
    if (nextPipe >= 0 && nextPipe < start) {
      nextPipe = line.indexOf('|', start);
    }
    if (nextPipe < 0) {
      break;
    }
    if (nextPipe >= start + PIPED_ARGS_MAX) {
      continue;
    }
    const pipe = findPipeAfterArguments(line, start);
    if (pipe < 0 || !PIPED_SINK_RE.test(line.slice(pipe, pipe + 160))) {
      continue;
    }
    out += line.slice(cursor, start) + maskPipedArguments(match[1], line.slice(start, pipe));
    cursor = pipe;
  }
  return out + line.slice(cursor);
}

export function redactConsoleLine(line: string): string {
  if (PASSWD_STATUS_RE.test(line.trim())) {
    return line;
  }
  const masked = redactSecretText(
    line.replace(QUOTED_SECRET_ASSIGNMENT_RE, `$1"${REDACTED}"`).replace(KICKSTART_ROOTPW_RE, `$1${REDACTED}`),
  )
    .replace(SHORT_SECRET_ASSIGNMENT_RE, `$1${REDACTED}`)
    .replace(OPTION_SECRET_RE, `$1${REDACTED}`)
    .replace(TOOL_PASSWORD_FLAG_RE, `$1$2${REDACTED}`)
    .replace(IPMITOOL_PASSWORD_FLAG_RE, `$1$2${REDACTED}`)
    .replace(MYSQLADMIN_PASSWORD_RE, `$1$2${REDACTED}`)
    .replace(CURL_USER_RE, maskCurlUser);
  return maskPipedPasswords(masked)
    .replace(
      HERE_STRING_PASSWORD_RE,
      (_match, head: string, argument: string) => `${head}${maskCredentialArgument(argument)}`,
    )
    .replace(ANSWER_FILE_RE, `$1${REDACTED}`)
    .replace(USERNAME_SECRET_RE, `$1${REDACTED}`)
    .replace(SWITCH_LEVEL_SECRET_RE, `$1${REDACTED}`)
    .replace(ENABLE_SECRET_RE, `$1${REDACTED}`)
    .replace(SNMP_COMMUNITY_RE, `$1${REDACTED}`)
    .replace(KEY_STRING_RE, `$1${REDACTED}`)
    .replace(WPA_SECRET_RE, `$1${REDACTED}`)
    .replace(GENERATED_PASSWORD_COLON_RE, `$1${REDACTED}`)
    .replace(GENERATED_PASSWORD_IS_RE, `$1${REDACTED}`)
    .replace(PROMPT_ECHO_RE, `$1${REDACTED}`)
    .replace(PREFIXED_TOKEN_RE, REDACTED)
    .replace(CRYPT_HASH_RE, REDACTED);
}

export const CUT_CONTEXT_CHARS = 768;
const OPEN_JWT_RE = /(?<![\w-])eyJ[\w-]*(?:\.[\w-]*)?$/;

// A cut is safe when screening the text beside it in two pieces masks what screening it whole masks.
// The check judges control-processed text; `from` widens what precedes the cut, 0 for the whole piece.
export function isCutRedactionSafe(text: string, cut: number, from = Math.max(0, cut - CUT_CONTEXT_CHARS)): boolean {
  const before = processControlChars(text.slice(from, cut));
  const after = processControlChars(text.slice(cut, cut + CUT_CONTEXT_CHARS));
  const whole = processControlChars(text.slice(from, cut + CUT_CONTEXT_CHARS));
  if (PEM_BEGIN_RE.test(whole) && !PEM_BEGIN_RE.test(before) && !PEM_BEGIN_RE.test(after)) {
    return false;
  }
  if (armsNextLine(whole) && !armsNextLine(after)) {
    return false;
  }
  return redactConsoleLine(whole) === redactConsoleLine(before) + redactConsoleLine(after);
}

// A closing quote that changes how the text is screened means a quoted secret value is still open at its end.
export function endsInOpenSecret(text: string): boolean {
  if (OPEN_JWT_RE.test(text)) {
    return true;
  }
  if (!/["']/.test(text)) {
    return false;
  }
  const base = redactConsoleLine(text);
  return ['"', "'"].some((quote) => redactConsoleLine(text + quote) !== base + quote);
}

function endsWithSecretPrompt(line: string): boolean {
  const tail = line.trimEnd().slice(-PROMPT_TAIL_CHARS);
  return tail.endsWith(':') && SECRET_PROMPT_RE.test(tail);
}

function endsWithFirstBootBanner(line: string): boolean {
  return FIRST_BOOT_BANNER_RE.test(line.trimEnd().slice(-PROMPT_TAIL_CHARS));
}

function armsNextLine(line: string): boolean {
  return endsWithSecretPrompt(line) || endsWithFirstBootBanner(line);
}

export interface ConsoleRedactor {
  redact(line: string): string;
}

export function createConsoleRedactor(): ConsoleRedactor {
  let pemLinesLeft = 0;
  let maskNextLine = false;
  let firstBootLinesLeft = 0;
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
      if (line.trim() === '') {
        return line;
      }
      const prompt = endsWithSecretPrompt(line);
      let out: string;
      if (maskNextLine && !prompt) {
        out = REDACTED;
      } else {
        out = redactConsoleLine(line);
        if (firstBootLinesLeft > 0) {
          if (FIRST_BOOT_USER_LINE_RE.test(line)) {
            out = line.replace(FIRST_BOOT_USER_LINE_RE, `$1${REDACTED}`);
            firstBootLinesLeft -= 1;
          } else {
            firstBootLinesLeft = 0;
          }
        }
        if (endsWithFirstBootBanner(line)) {
          firstBootLinesLeft = FIRST_BOOT_MAX_LINES;
        }
      }
      maskNextLine = prompt;
      return out;
    },
  };
}
