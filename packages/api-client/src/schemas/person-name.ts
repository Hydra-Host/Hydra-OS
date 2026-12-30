import { z } from 'zod';

import { codePointToken, disallowedCharactersMessage, unlessUnchanged } from './plain-text';

export const PERSON_NAME_RULES =
  'Control characters, line and paragraph separators, direction controls and < > are rejected.';

// Control characters, line and paragraph separators, direction controls, and the angle brackets of markup.
const DISALLOWED_PERSON_NAME_CHARACTER = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069<>]/gu;

const disallowedPersonNameToken = (character: string) =>
  character === '<' || character === '>' ? character : codePointToken(character.codePointAt(0) ?? 0);

export const personNameViolationMessage = (fieldLabel: string, value: string): string | null => {
  const found = [...value.matchAll(DISALLOWED_PERSON_NAME_CHARACTER)].map((match) =>
    disallowedPersonNameToken(match[0]),
  );
  return found.length > 0 ? disallowedCharactersMessage(fieldLabel, found) : null;
};

export const rejectDisallowedPersonName =
  (fieldLabel: string) =>
  (value: string, ctx: z.RefinementCtx): void => {
    const message = personNameViolationMessage(fieldLabel, value);
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  };

export function personNameInputSchema(fieldLabel: string, storedValue: string | null | undefined = null) {
  return z
    .string()
    .trim()
    .min(1, `${fieldLabel} is required`)
    .superRefine(unlessUnchanged(storedValue, rejectDisallowedPersonName(fieldLabel)));
}
