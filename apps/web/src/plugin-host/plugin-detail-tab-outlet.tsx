import { findEntityDetailTab, type DetailTabEntity } from '@hydrahost/plugin-sdk';
import { notFound } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { BootScreen } from '~/components/boot-screen';
import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';

import { GatedPluginBody } from './gated-plugin-body';
import { PluginErrorBoundary } from './plugin-error-boundary';
import { usePluginRegistry } from './plugin-registry-provider';

interface Props {
  entity: DetailTabEntity;
  entityId: string;
  pluginId: string;
  segment: string;
}

export function PluginDetailTabOutlet({ entity, entityId, pluginId, segment }: Props): ReactNode {
  const registry = usePluginRegistry();
  const organizationId = useActiveOrganizationId();
  const contribution = findEntityDetailTab(registry.slots.get('entity-detail-tabs') ?? [], entity, pluginId, segment);

  if (contribution === undefined) throw notFound();
  if (organizationId === undefined) return <BootScreen />;

  const Component = contribution.component;
  return (
    <PluginErrorBoundary key={`${pluginId}:${segment}`} pluginId={pluginId}>
      <GatedPluginBody requiredPermission={contribution.requiredPermission}>
        <Component entity={entity} entityId={entityId} organizationId={organizationId} />
      </GatedPluginBody>
    </PluginErrorBoundary>
  );
}
