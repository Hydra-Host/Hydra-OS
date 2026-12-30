import { z } from 'zod';

// registry bounds are optional and nullable, so an absent bound constrains nothing
const bound = z
  .number()
  .nullish()
  .catch(null)
  .transform((value) => value ?? null);

export const attributeRegistryEntrySchema = z
  .object({
    LowerBound: bound,
    UpperBound: bound,
    ScalarIncrement: bound,
    MinLength: bound,
    MaxLength: bound,
  })
  .passthrough();

export type AttributeRegistryEntry = z.infer<typeof attributeRegistryEntrySchema>;
