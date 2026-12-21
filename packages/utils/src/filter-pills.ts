/** Pill value of an `allowNone` field that selects rows where the field is unset. */
export const NONE_FILTER_VALUE = '__none__';

export interface FilterPill {
  field: string;
  operator: string;
  value: string;
}

/**
 * The `options` the pills keep for one enum field: eq pills OR together, neq pills drop their value.
 * Undefined when no pill names the field, so the caller can fall back to its default view.
 */
export function pillValues<T extends string>(
  pills: readonly FilterPill[],
  field: string,
  options: readonly T[],
): T[] | undefined {
  const matched = pills.flatMap(({ field: name, operator, value }) => {
    const option = options.find((candidate) => candidate.toLowerCase() === value.toLowerCase());
    return name === field && option && (operator === 'eq' || operator === 'neq') ? [{ operator, option }] : [];
  });
  if (matched.length === 0) return undefined;
  const wanted = matched.filter(({ operator }) => operator === 'eq').map(({ option }) => option);
  const dropped = matched.filter(({ operator }) => operator === 'neq').map(({ option }) => option);
  return options.filter((option) => (wanted.length === 0 || wanted.includes(option)) && !dropped.includes(option));
}

/** The one value the pills narrow a field to, for an endpoint whose param takes a single value. */
export function singlePillValue<T extends string>(
  pills: readonly FilterPill[],
  field: string,
  options: readonly T[],
): T | undefined {
  const values = pillValues(pills, field, options);
  return values?.length === 1 ? values[0] : undefined;
}
