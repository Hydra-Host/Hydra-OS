import type { PrefixListRuleWithList } from '@repo/api-client';
import { PrefixListRuleActionBadge } from '@repo/domain-ui/components/bgp-badges';
import { DetailSection, SummaryRow } from '@repo/ui/components/detail-section';
import { definePanel } from '@repo/ui/components/entity-panel';
import { formatShortDateTime } from '@repo/utils';
import { linkOptions } from '@tanstack/react-router';
import { Clock, Info } from 'lucide-react';

import { EntityChip, entityIcon } from '~/components/entity-chip';
import { tsr } from '~/lib/api';

function usePrefixListRule(id: string) {
  const { data, isPending } = tsr.getPrefixListRule.useQuery({
    queryKey: ['prefix-list-rule', id],
    queryData: { params: { id } },
    // Rules change on the prefix list pages, which do not invalidate this query.
    staleTime: 0,
  });
  return { item: data?.status === 200 ? data.body : null, isPending };
}

export const prefixListRulePanel = definePanel<PrefixListRuleWithList>(entityIcon('prefixListRule'), {
  useItem: usePrefixListRule,
  title: (rule) => `${rule.prefixList.name} · Seq ${rule.sequence}`,
  status: (rule) => <PrefixListRuleActionBadge action={rule.action} />,
  sections: (rule) => (
    <>
      <DetailSection icon={Info} title="Rule">
        <SummaryRow label="Prefix list">
          <EntityChip kind="prefixList" id={rule.prefixList.id} label={rule.prefixList.name} />
        </SummaryRow>
        <SummaryRow label="Sequence">{rule.sequence}</SummaryRow>
        <SummaryRow label="Action">
          <PrefixListRuleActionBadge action={rule.action} />
        </SummaryRow>
        <SummaryRow label="Prefix">{rule.prefix ?? 'any'}</SummaryRow>
        <SummaryRow label="ge">{rule.ge}</SummaryRow>
        <SummaryRow label="le">{rule.le}</SummaryRow>
      </DetailSection>
      <DetailSection icon={Clock} title="Timestamps">
        <SummaryRow label="Created">{formatShortDateTime(rule.createdAt)}</SummaryRow>
        <SummaryRow label="Updated">{formatShortDateTime(rule.updatedAt)}</SummaryRow>
      </DetailSection>
    </>
  ),
  fullPage: (rule) =>
    linkOptions({ to: '/bgp/prefix-lists/$prefixListId', params: { prefixListId: rule.prefixListId } }),
});
