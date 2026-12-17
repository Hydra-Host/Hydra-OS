import { describe, expect, it } from 'vitest';

import { nameBreadcrumb } from '../name-breadcrumb';

describe('nameBreadcrumb', () => {
  const crumb = nameBreadcrumb('Region');

  it('uses the name of the loader data', () => {
    expect(crumb({ id: 'r1', name: 'Europe' })).toBe('Europe');
  });

  it.each([undefined, null, 'Europe', { name: 7 }, {}])('falls back to the noun for %j', (loaderData) => {
    expect(crumb(loaderData)).toBe('Region');
  });
});
