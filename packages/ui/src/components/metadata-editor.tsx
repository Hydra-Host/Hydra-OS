import { Plus, Trash2 } from 'lucide-react';

import { Button } from './button';
import { Input } from './input';
import { Label } from './label';

export type Metadata = Record<string, string>;

/** One free-form metadata field as the user types it. */
export interface MetadataField {
  key: string;
  value: string;
}

const without = (metadata: Metadata, keys: readonly string[]) =>
  Object.entries(metadata).filter(([key]) => !keys.includes(key));

export const metadataFields = (metadata: Metadata): MetadataField[] =>
  Object.entries(metadata).map(([key, value]) => ({ key, value }));

// A blank row the user added and left is not a field.
const filled = (fields: MetadataField[]) => fields.filter((field) => field.key.trim() || field.value.trim());

export const metadataFrom = (fields: MetadataField[]): Metadata =>
  Object.fromEntries(filled(fields).map((field) => [field.key.trim(), field.value]));

/** What to send to an API that merges metadata per key: changed values, and "" for each removed key. */
export const metadataChanges = (stored: Metadata, next: Metadata): Metadata => {
  const kept = new Set(Object.keys(next));
  return Object.fromEntries([
    ...Object.keys(stored)
      .filter((key) => !kept.has(key))
      .map((key) => [key, '']),
    ...Object.entries(next).filter(([key, value]) => stored[key] !== value),
  ]);
};

/**
 * The first thing wrong with the fields, or null.
 * @param taken keys a dedicated control already owns
 * @param validate the caller's own rules for the resulting metadata, e.g. an API schema
 */
export function metadataProblem(
  fields: MetadataField[],
  taken: readonly string[] = [],
  validate?: (metadata: Metadata) => string | null,
): string | null {
  const keys = filled(fields).map((field) => field.key.trim());
  if (keys.includes('')) return 'Enter a key for every metadata field.';
  const reserved = keys.find((key) => taken.includes(key));
  if (reserved) return `The metadata key "${reserved}" is already in use.`;
  const repeated = keys.find((key, index) => keys.indexOf(key) !== index);
  if (repeated) return `The metadata key "${repeated}" is used twice.`;
  return validate?.(metadataFrom(fields)) ?? null;
}

function EmptyMetadata() {
  return <p className="text-text-muted text-sm">No metadata has been added.</p>;
}

/** Read view of every key the caller does not already show elsewhere. */
export function MetadataList({
  metadata,
  handled = [],
  empty = false,
}: {
  metadata: Metadata;
  handled?: readonly string[];
  /** Show the empty line instead of nothing when no keys are left. */
  empty?: boolean;
}) {
  const entries = without(metadata, handled);
  if (entries.length === 0) return empty ? <EmptyMetadata /> : null;
  return (
    <span className="flex flex-col">
      {entries.map(([key, value]) => (
        <span key={key} className="font-mono text-xs break-all">
          <span className="text-text-muted">{key}:</span> {value}
        </span>
      ))}
    </span>
  );
}

/** Key/value rows for free-form metadata. Validate with `metadataProblem` before saving. */
export function MetadataEditor({
  id,
  label,
  fields,
  onChange,
}: {
  id: string;
  label: string;
  fields: MetadataField[];
  onChange: (fields: MetadataField[]) => void;
}) {
  const set = (index: number, change: Partial<MetadataField>) =>
    onChange(fields.map((field, at) => (at === index ? { ...field, ...change } : field)));
  return (
    <div role="group" aria-labelledby={`${id}-label`} className="flex flex-col gap-2">
      <Label id={`${id}-label`}>{label}</Label>
      {fields.length === 0 ? <EmptyMetadata /> : null}
      {fields.map((field, index) => (
        // Rows have no identity of their own: a key can be blank or repeated while the user types.
        <div key={index} className="grid grid-cols-[1fr_1fr_auto] gap-2">
          <Input
            aria-label={`${label} key ${index + 1}`}
            placeholder="Key"
            value={field.key}
            onChange={(event) => set(index, { key: event.target.value })}
          />
          <Input
            aria-label={`${label} value ${index + 1}`}
            placeholder="Value"
            value={field.value}
            onChange={(event) => set(index, { value: event.target.value })}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-9 px-0"
            aria-label={`Remove ${label.toLowerCase()} field ${index + 1}`}
            onClick={() => onChange(fields.filter((_, at) => at !== index))}
          >
            <Trash2 size={14} />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() => onChange([...fields, { key: '', value: '' }])}
      >
        <Plus size={14} /> Add field
      </Button>
    </div>
  );
}
