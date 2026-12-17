import type { Facility } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type FacilityField = ModelFieldPaths<Facility>;

const sortableFields = {
  name: 'name',
  operator: 'operator',
  createdAt: 'createdAt',
} as const;

export const facilityPaginationConfig = createPaginationConfig<FacilityField>({
  searchableFields: ['name', 'operator'],
  filterFields: {},
  sortableFields,
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});

// `internalName` is operator-only: a tenant search over it would reveal which labels exist.
export const facilityOperatorPaginationConfig = createPaginationConfig<FacilityField>({
  searchableFields: ['name', 'internalName', 'operator'],
  filterFields: {},
  sortableFields,
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});
