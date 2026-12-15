import type { OperatorOrganization, OperatorOrganizationsType } from '@repo/api-client';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { okBody } from './api-errors';
import { operatorApi } from './operator-api';

export interface OperatorOrganizationsState {
  organizations: OperatorOrganization[];
  options: { value: string; label: string }[];
  isPending: boolean;
  error: unknown;
}

const NO_ORGANIZATIONS: OperatorOrganization[] = [];

export function useOperatorOrganizations(type: OperatorOrganizationsType = 'all'): OperatorOrganizationsState {
  const query = useQuery({
    queryKey: ['operator-organizations', type],
    queryFn: async () => okBody(await operatorApi.listOperatorOrganizations({ query: { type } })),
  });
  const organizations = query.data ?? NO_ORGANIZATIONS;
  const options = useMemo(() => organizations.map((org) => ({ value: org.id, label: org.name })), [organizations]);
  return { organizations, options, isPending: query.isPending, error: query.error };
}
