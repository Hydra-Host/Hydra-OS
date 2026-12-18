/** Flatten the per-layer-group customization record into the slug list the engine consumes. */
export function flattenCustomizations(input: Record<string, string | string[]> | null | undefined): string[] | null {
  if (!input) return null;
  const values = Object.values(input).flat();
  return values.length > 0 ? values : null;
}
