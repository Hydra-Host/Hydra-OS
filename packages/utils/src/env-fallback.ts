const noticed = new Set<string>();

/**
 * The value of `newName`, else of `oldName`, the name it replaces. An empty value counts as unset, as in
 * `envParsed`. The first read of an old name prints one notice per process, on stderr.
 */
export function envFallback(
  newName: string,
  oldName: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env[newName];
  if (value !== undefined && value !== '') return value;
  const old = env[oldName];
  if (old === undefined || old === '') return undefined;
  if (!noticed.has(oldName)) {
    noticed.add(oldName);
    console.warn(`${oldName} is an old name that still works; set ${newName} instead.`);
  }
  return old;
}
