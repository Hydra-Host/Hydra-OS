import type { PrefixListRule, PrefixListRuleWithList } from '@repo/api-client';
import { nameSummary } from 'src/common/summary-select';
import type { z } from 'zod';
import type { PrefixListRulePersistenceSchema, PrefixListRuleWithListRow } from './prefix-list-rule.record';

export class PrefixListRulePresenter {
  static toResponse(data: z.infer<typeof PrefixListRulePersistenceSchema>): PrefixListRule {
    return {
      id: data.id,
      action: data.action,
      prefix: data.prefix,
      ge: data.ge,
      le: data.le,
      sequence: data.sequence,
      prefixListId: data.prefixListId,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }

  static toResponseWithList(data: PrefixListRuleWithListRow): PrefixListRuleWithList {
    return { ...this.toResponse(data), prefixList: nameSummary(data.prefixList) };
  }
}
