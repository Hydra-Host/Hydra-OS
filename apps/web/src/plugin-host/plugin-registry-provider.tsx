import type { SlotContributionEntry, SlotContributionsReader, SlotId } from '@hydrahost/plugin-sdk';
import { PluginPermissionsContext, SlotContributionsContext } from '@hydrahost/plugin-sdk/react';
import { useSession } from '@repo/auth/client';
import { isRecord } from '@repo/utils';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { PLUGIN_HOST_CONTEXT_QUERY } from '~/hooks/plugin-host-context-query';
import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';
import { usePermissions } from '~/hooks/use-permissions';

import type { CorePathMatcher } from './public-routes';
import { EMPTY_PLUGIN_REGISTRY, loadPluginRegistry, type PluginRegistry } from './registry';

const PluginRegistryContext = createContext<PluginRegistry | null>(null);

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  isCorePath: CorePathMatcher;
  /** Gets each registry before the children render with it, and the empty one when the identity changes. */
  onRegistry?: (registry: PluginRegistry) => void;
}

const EMPTY_REGISTRY = EMPTY_PLUGIN_REGISTRY;

// the registry accepted each entry for its slot id, so the reader checks only that the contribution is an object
function slotContributionsReader(registry: PluginRegistry): SlotContributionsReader {
  return {
    read: <K extends SlotId>(slot: K): readonly SlotContributionEntry<K>[] =>
      (registry.slots.get(slot) ?? []).filter((entry): entry is SlotContributionEntry<K> =>
        isRecord(entry.contribution),
      ),
  };
}

export function PluginRegistryProvider({ children, fallback, isCorePath, onRegistry }: Props) {
  const [loaded, setLoaded] = useState<{ identityKey: string; registry: PluginRegistry } | null>(null);
  const { data: session } = useSession();
  const activeOrgId = useActiveOrganizationId();
  const queryClient = useQueryClient();

  const identityKey = session ? `${session.user.id}:${activeOrgId ?? ''}` : 'anon';

  // the effects call the callback of the last render, so a new function on each render does not load the registry again
  const onRegistryRef = useRef(onRegistry);
  useLayoutEffect(() => {
    onRegistryRef.current = onRegistry;
  });

  // a layout effect, so the routes of the old identity are gone before the browser paints
  useLayoutEffect(() => {
    onRegistryRef.current?.(EMPTY_PLUGIN_REGISTRY);
    // the key of the host-context query names no identity, so the mount gate would read the facts of the old one
    void queryClient.resetQueries({ queryKey: PLUGIN_HOST_CONTEXT_QUERY.queryKey });
  }, [identityKey, queryClient]);

  useEffect(() => {
    let cancelled = false;
    loadPluginRegistry(isCorePath)
      .then((registry) => {
        if (cancelled) return;
        // before the state update: the children must not render with a registry whose routes are not mounted
        onRegistryRef.current?.(registry);
        setLoaded({ identityKey, registry });
      })
      .catch((err: unknown) => {
        console.error('[plugin-host] registry load failed:', err);
        if (!cancelled) setLoaded({ identityKey, registry: EMPTY_PLUGIN_REGISTRY });
      });
    return () => {
      cancelled = true;
    };
  }, [identityKey, isCorePath]);

  // On identity change serve EMPTY (stale registry could leak operator-only slots/routes) but stay mounted (unmounting drops in-flight navigation, e.g. the 2FA post-verify redirect).
  const registry = loaded !== null && loaded.identityKey === identityKey ? loaded.registry : EMPTY_REGISTRY;
  const slotReader = useMemo(() => slotContributionsReader(registry), [registry]);

  if (loaded === null) {
    return <>{fallback ?? null}</>;
  }
  return (
    <PluginRegistryContext.Provider value={registry}>
      <SlotContributionsContext.Provider value={slotReader}>
        <PluginPermissionsContext.Provider value={usePermissions}>{children}</PluginPermissionsContext.Provider>
      </SlotContributionsContext.Provider>
    </PluginRegistryContext.Provider>
  );
}

export function usePluginRegistry(): PluginRegistry {
  const registry = useContext(PluginRegistryContext);
  if (!registry) {
    throw new Error('usePluginRegistry must be used inside <PluginRegistryProvider>');
  }
  return registry;
}
