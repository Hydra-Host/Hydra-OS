import { EMAIL_LOCAL_PART_MAX_LENGTH, EMAIL_MAX_LENGTH } from '@repo/api-client';
import { domainToASCII } from 'node:url';

// Bounds the work on hostile input before any trimming or matching runs.
const MAX_INPUT_LENGTH = 512;
const MAX_DOMAIN_LENGTH = 253;

const WHITESPACE_OR_CONTROL = /[\s\p{Cc}]/u;
const DOT_ATOM = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const QUOTED_STRING = /^"(?:[\x21\x23-\x5b\x5d-\x7e]|\\[\x21-\x7e])*"$/;
// domainToASCII parses like a URL host and silently drops a port or path, so ASCII outside letters, digits, dot and hyphen never reaches it.
const ASCII_OUTSIDE_HOSTNAME = /[^a-zA-Z0-9.\-\u{80}-\u{10FFFF}]/u;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_DIGITS = /^\d+$/;

export interface ParsedEmailAddress {
  localPart: string;
  /** Lowercase ASCII (punycode) form, with no trailing dot. */
  domain: string;
}

/** The one comparison form of a host name, or `null` when it is not a registrable DNS name (IP literals included). */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT_LENGTH) return null;
  const trimmed = input.trim();
  const candidate = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (candidate === '' || candidate.length > MAX_DOMAIN_LENGTH) return null;
  if (WHITESPACE_OR_CONTROL.test(candidate) || ASCII_OUTSIDE_HOSTNAME.test(candidate)) return null;
  let ascii: string;
  try {
    ascii = domainToASCII(candidate).toLowerCase();
  } catch {
    return null;
  }
  if (ascii.length > MAX_DOMAIN_LENGTH) return null;
  const labels = ascii.split('.');
  const topLevel = labels[labels.length - 1];
  if (labels.length < 2 || topLevel === undefined || ALL_DIGITS.test(topLevel)) return null;
  return labels.every((label) => DOMAIN_LABEL.test(label)) ? ascii : null;
}

/** Splits an address only when it parses without guessing; anything ambiguous is `null`. Never throws. */
export function parseEmailAddress(input: unknown): ParsedEmailAddress | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT_LENGTH) return null;
  const address = input.trim();
  if (address === '' || address.length > EMAIL_MAX_LENGTH || WHITESPACE_OR_CONTROL.test(address)) return null;
  const at = address.lastIndexOf('@');
  if (at <= 0) return null;
  const localPart = address.slice(0, at);
  if (localPart.length > EMAIL_LOCAL_PART_MAX_LENGTH) return null;
  // An unquoted local part cannot hold an @, so a second one fails here instead of being split on.
  if (!DOT_ATOM.test(localPart) && !QUOTED_STRING.test(localPart)) return null;
  const domain = normalizeDomain(address.slice(at + 1));
  return domain === null ? null : { localPart, domain };
}

/** The canonical domain of an email address, or `null` when the address does not parse cleanly. */
export function normalizeEmailDomain(email: unknown): string | null {
  return parseEmailAddress(email)?.domain ?? null;
}
