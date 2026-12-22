import { z } from 'zod';

// a registered symbol, so two copies of the SDK in one process read the same marker
const SECRET_MARKER = Symbol.for('hydraos.secret-setting');

/** Marks a settings field as secret: the hub never sends its value, or that of a field that holds it.
 * @experimental */
export function secretSetting<T extends z.ZodTypeAny>(schema: T): T {
  // zod copies `_def` into the schema that `.describe()` or `.min()` returns, and drops instance properties
  Object.defineProperty(schema._def, SECRET_MARKER, { value: true, enumerable: true });
  return schema;
}

function hasMarker(def: unknown): boolean {
  return typeof def === 'object' && def !== null && SECRET_MARKER in def && def[SECRET_MARKER] === true;
}

// a type with no schema inside it. A type in neither list, such as a lazy schema, counts as secret
const PLAIN_LEAVES = [
  z.ZodString,
  z.ZodNumber,
  z.ZodNaN,
  z.ZodBigInt,
  z.ZodBoolean,
  z.ZodDate,
  z.ZodSymbol,
  z.ZodUndefined,
  z.ZodNull,
  z.ZodNever,
  z.ZodVoid,
  z.ZodLiteral,
  z.ZodEnum,
  z.ZodNativeEnum,
];

/** One schema inside a settings schema, and its place: an object `key`, a `value` of any key, the `entryKey`
 * of a map or record, a list `item`, or the `same` value behind a wrapper or a union. @experimental */
export type SettingSchemaStep =
  | { readonly kind: 'key'; readonly key: string; readonly schema: z.ZodTypeAny }
  | { readonly kind: 'value' | 'entryKey' | 'item' | 'same'; readonly schema: z.ZodTypeAny };

function steps(kind: 'value' | 'entryKey' | 'item' | 'same', schemas: readonly z.ZodTypeAny[]): SettingSchemaStep[] {
  return schemas.map((schema) => ({ kind, schema }));
}

/** The schemas one step inside a settings schema. `undefined` for a type that the walk cannot look into,
 * such as `z.lazy` or `z.unknown`. @experimental */
export function settingSchemaSteps(node: z.ZodTypeAny): SettingSchemaStep[] | undefined {
  if (PLAIN_LEAVES.some((leaf) => node instanceof leaf)) return [];
  if (node instanceof z.ZodObject) {
    return [
      ...Object.entries<z.ZodTypeAny>(node.shape).map(([key, schema]): SettingSchemaStep => ({
        kind: 'key',
        key,
        schema,
      })),
      ...steps('value', [node._def.catchall]),
    ];
  }
  if (node instanceof z.ZodEffects) return steps('same', [node.innerType()]);
  if (node instanceof z.ZodPipeline) return steps('same', [node._def.in, node._def.out]);
  if (node instanceof z.ZodOptional || node instanceof z.ZodNullable) return steps('same', [node.unwrap()]);
  if (node instanceof z.ZodDefault) return steps('same', [node.removeDefault()]);
  if (node instanceof z.ZodCatch) return steps('same', [node.removeCatch()]);
  if (node instanceof z.ZodBranded || node instanceof z.ZodReadonly || node instanceof z.ZodPromise) {
    return steps('same', [node.unwrap()]);
  }
  if (node instanceof z.ZodArray) return steps('item', [node.element]);
  if (node instanceof z.ZodSet) return steps('item', [node._def.valueType]);
  if (node instanceof z.ZodRecord || node instanceof z.ZodMap) {
    return [...steps('entryKey', [node.keySchema]), ...steps('value', [node.valueSchema])];
  }
  if (node instanceof z.ZodTuple) {
    return steps('item', node._def.rest === null ? [...node.items] : [...node.items, node._def.rest]);
  }
  if (node instanceof z.ZodUnion || node instanceof z.ZodDiscriminatedUnion) return steps('same', [...node.options]);
  if (node instanceof z.ZodIntersection) return steps('same', [node._def.left, node._def.right]);
  return undefined;
}

/** Whether the schema, or one that it wraps or holds, has the {@link secretSetting} marker.
 * A schema of a type that the reader cannot look into is secret too. @experimental */
export function isSecretSetting(schema: z.ZodTypeAny): boolean {
  const visit = (node: z.ZodTypeAny): boolean => {
    if (hasMarker(node._def)) return true;
    const inner = settingSchemaSteps(node);
    return inner === undefined || inner.some((step) => visit(step.schema));
  };
  return visit(schema);
}
