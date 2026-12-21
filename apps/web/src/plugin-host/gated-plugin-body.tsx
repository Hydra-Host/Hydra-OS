import { contributionAllowed, type PluginRequiredPermission } from '@hydrahost/plugin-sdk';
import { Suspense, type ReactNode } from 'react';

import { AccessDeniedCard } from '~/components/access-denied-card';
import { BootScreen } from '~/components/boot-screen';
import { usePermissions } from '~/hooks/use-permissions';

interface Props {
  requiredPermission: PluginRequiredPermission | undefined;
  children: ReactNode;
}

export function GatedPluginBody({ requiredPermission, children }: Props): ReactNode {
  const { can, isLoading } = usePermissions();
  if (requiredPermission && isLoading) return <BootScreen />;
  if (!contributionAllowed(requiredPermission, can, isLoading)) return <AccessDeniedCard />;
  return <Suspense fallback={<BootScreen />}>{children}</Suspense>;
}
