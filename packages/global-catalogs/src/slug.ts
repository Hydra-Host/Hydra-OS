import { BadRequestException } from '@nestjs/common';
import { slugify } from '@repo/utils';

// An all-punctuation name slugifies to '', which would collide with every other such name.
export function deriveSlug(entity: string, name: string): string {
  const slug = slugify(name);
  if (!slug) throw new BadRequestException(`${entity} name "${name}" produces an empty slug; supply one explicitly`);
  return slug;
}
