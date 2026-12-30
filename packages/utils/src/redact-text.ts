import { REDACTED, SECRET_KEYWORDS } from './redact-payload';

// the lookbehind pins one match start per word run, which keeps a long unbroken line linear
export const SECRET_ASSIGNMENT_KEY_SOURCE = `(?<![\\w.-])(["']?[\\w.-]*(?:${SECRET_KEYWORDS})[\\w.-]*["']?\\s*[=:]\\s*)`;
const SECRET_ASSIGNMENT_RE = new RegExp(
  `${SECRET_ASSIGNMENT_KEY_SOURCE}("[^"]*"|'[^']*'|(?:bearer|basic)\\s+\\S+|\\S+)`,
  'gi',
);
const AUTH_SCHEME_RE = /\b(bearer|basic)\s+([\w.~+/=-]{8,})/gi;
// an all-lowercase word after the scheme is prose such as `basic configuration`, not a credential
const PROSE_WORD_RE = /^[a-z]+$/;
const URL_USERINFO_RE = /(:\/\/[^\s/:@]+:)[^\s/@]+@/g;

/** Masks secret-shaped assignments, bearer and basic credentials and URL passwords in free text. Best effort. */
export function redactSecretText(text: string, replacement: string = REDACTED): string {
  return text
    .replace(SECRET_ASSIGNMENT_RE, (_match, key: string) => `${key}${replacement}`)
    .replace(AUTH_SCHEME_RE, (match, scheme: string, credential: string) =>
      PROSE_WORD_RE.test(credential) ? match : `${scheme} ${replacement}`,
    )
    .replace(URL_USERINFO_RE, (_match, prefix: string) => `${prefix}${replacement}@`);
}

// a shorter needle would mask ordinary words; every exact-match floor is tied to this value
export const MIN_EXACT_SECRET_CHARS = 4;

/** Replaces every occurrence of each needle, longest first so a needle inside another cannot split it. */
export function maskKnownSecrets(text: string, needles: Iterable<string>, replacement: string): string {
  return [...needles]
    .sort((a, b) => b.length - a.length)
    .reduce((out, needle) => out.split(needle).join(replacement), text);
}
