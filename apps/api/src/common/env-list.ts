/** The values of a comma separated environment variable, trimmed, with no empty value. */
export function splitEnvList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}
