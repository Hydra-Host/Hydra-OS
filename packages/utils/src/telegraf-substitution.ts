// For text written to the config unescaped (the operator-supplied addendum), both ${VAR} and @{store:secret} are
// refused; for values the renderer escapes, see hasTelegrafSecretReference.
export function hasTelegrafSubstitution(value: string): boolean {
  return value.includes('$') || hasTelegrafSecretReference(value);
}

// A device-supplied string may hold `$` (a renderer doubles it into telegraf's literal escape) but never `@{`,
// which has no escape.
export const TELEGRAF_SECRET_REFERENCE_MESSAGE = 'must not contain @{';

export function hasTelegrafSecretReference(value: string): boolean {
  return value.includes('@{');
}
