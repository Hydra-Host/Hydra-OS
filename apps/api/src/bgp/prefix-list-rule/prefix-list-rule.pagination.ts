import type { PrefixList, PrefixListRule } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type PrefixListRuleField = ModelFieldPaths<PrefixListRule, { prefixList: PrefixList }>;

export const prefixListRulePaginationConfig = createPaginationConfig<PrefixListRuleField>({
  searchableFields: ['prefix'],
  sortableFields: {
    prefixList: 'prefixList.name',
    sequence: 'sequence',
    action: 'action',
    prefix: { field: 'prefix', nullsLast: true },
    createdAt: 'createdAt',
  },
  defaultSort: [
    { field: 'prefixList', direction: 'asc' },
    { field: 'sequence', direction: 'asc' },
  ],
  defaultPageSize: 50,
  advancedFilterFields: {
    prefixList: { prismaField: 'prefixList.name', type: 'string' },
    action: { prismaField: 'action', type: 'string' },
  },
});
