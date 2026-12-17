/** An absent, empty or whitespace-only value becomes `null`; any other value is kept as given, untrimmed. */
export const blankToNull = (value: string | null | undefined): string | null =>
  value && value.trim() !== '' ? value : null;
