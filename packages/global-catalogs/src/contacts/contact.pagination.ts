import { createPaginationConfig } from '@repo/database/pagination';

export const contactPaginationConfig = createPaginationConfig<'name' | 'email' | 'phone' | 'createdAt'>({
  searchableFields: ['name', 'email', 'phone'],
  filterFields: {},
  sortableFields: {
    name: 'name',
    email: 'email',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'createdAt', direction: 'asc' }],
});
