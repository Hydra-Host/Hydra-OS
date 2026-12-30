import { z } from 'zod';

export const BIDI_CONTROLS: readonly string[] = [
  '\u202E',
  '\u202D',
  '\u200E',
  '\u200F',
  '\u202A',
  '\u202B',
  '\u202C',
  '\u2066',
  '\u2067',
  '\u2068',
  '\u2069',
  '\u061C',
];

// Removed in this order by the hub's anti-spoofing sanitizer; the order is load-bearing (`&am/p;` strips to '').
export const PLAIN_TEXT_DISALLOWED_PATTERNS = [
  /[<>"'/\\]/g,
  /&(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g,
  new RegExp(`[${BIDI_CONTROLS.join('')}]`, 'g'),
] as const;

export const PLAIN_TEXT_RULES = '< > " \' / \\, HTML entities and bidi control characters are rejected.';

export const codePointToken = (codePoint: number) => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

export const disallowedCharactersMessage = (fieldLabel: string, tokens: readonly string[]) =>
  `${fieldLabel} contains characters that are not allowed: ${[...new Set(tokens)].join(' ')}`;

const visibleDisallowedToken = (match: string) =>
  BIDI_CONTROLS.includes(match) ? codePointToken(match.charCodeAt(0)) : match;

export const rejectDisallowedPlainText =
  (fieldLabel: string) =>
  (value: string, ctx: z.RefinementCtx): void => {
    const found = PLAIN_TEXT_DISALLOWED_PATTERNS.flatMap((pattern) => [...value.matchAll(pattern)])
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((match) => visibleDisallowedToken(match[0]));
    if (found.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: disallowedCharactersMessage(fieldLabel, found),
      });
    }
  };

// Missing stored text counts as '', so a cleared field matches and is not resent.
export const isUnchangedPlainText =
  (storedValue: string | null | undefined) =>
  (value: string): boolean =>
    value.trim() === (storedValue ?? '').trim();

export const unlessUnchanged =
  (storedValue: string | null | undefined, refine: (value: string, ctx: z.RefinementCtx) => void) =>
  (value: string, ctx: z.RefinementCtx): void => {
    if (isUnchangedPlainText(storedValue)(value)) return;
    refine(value, ctx);
  };

export const rejectDisallowedPlainTextUnlessUnchanged = (fieldLabel: string, storedValue: string | null) =>
  unlessUnchanged(storedValue, rejectDisallowedPlainText(fieldLabel));

export function plainTextInputSchema(
  fieldLabel: string,
  storedValue: string | null = null,
  bounds?: {
    min: number;
    max: number;
    minMessage?: string;
    maxMessage?: string;
  },
) {
  const refine = rejectDisallowedPlainTextUnlessUnchanged(fieldLabel, storedValue);
  const trimmed = z.string().trim();
  if (!bounds) return trimmed.superRefine(refine);
  const minSchema =
    bounds.minMessage === undefined ? trimmed.min(bounds.min) : trimmed.min(bounds.min, bounds.minMessage);
  const maxSchema =
    bounds.maxMessage === undefined ? minSchema.max(bounds.max) : minSchema.max(bounds.max, bounds.maxMessage);
  return maxSchema.superRefine(refine);
}
