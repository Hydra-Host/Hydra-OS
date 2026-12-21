import {
  isSlotComponent,
  type PublicNavbarContribution,
  type SlotContributionMap,
  type SlotRegionProps,
} from '@hydrahost/plugin-sdk';
import { Card, CardContent, CardHeader, CardTitle } from '@repo/ui/components/card';
import { isRecord } from '@repo/utils';
import { useLocation, useRouter } from '@tanstack/react-router';
import type { ComponentType, ReactNode } from 'react';

import { safeExternalHref, safeInternalPath } from '@repo/ui/lib/nav';
import { followInternalNavClick } from '~/lib/nav';

import { PluginErrorBoundary } from './plugin-error-boundary';
import { usePluginRegistry } from './plugin-registry-provider';
import type { RegionRegistryEntry, SlotRegistryEntry } from './registry';

type CoreSlot = keyof SlotContributionMap;

type ComponentSlot = {
  [K in CoreSlot]: SlotContributionMap[K] extends { component: unknown } ? K : never;
}[CoreSlot];

type SlotComponentProps<K extends CoreSlot> = SlotContributionMap[K] extends { component: ComponentType<infer P> }
  ? P
  : never;

// the host adds pluginId itself, so a mount passes only the rest of the slot props
type HostProps<K extends CoreSlot> = Omit<SlotRegionProps<K>, 'pluginId' | 'contributions'>;

type Props =
  | { [K in ComponentSlot]: { name: K } & HostProps<K> }[ComponentSlot]
  | { name: 'public-navbar'; variant: 'desktop' | 'mobile'; onNavigate?: () => void };

// a wrong literal here is a compile error, so the table cannot drift from the SDK slot props
const PASSES_PLUGIN_ID: { [K in ComponentSlot]: 'pluginId' extends keyof SlotComponentProps<K> ? true : false } = {
  'dashboard-widget': true,
  'inventory-page-extras': true,
  'inventory-item-cta': true,
  'inventory-device-provision': true,
  'app-banner': false,
  'deployment-header-actions': false,
  'deployment-overview-cards': false,
  'organization-settings-extras': false,
  'app-header-actions': false,
  'entity-detail-tabs': false,
};

// the dashboard frames each widget in a card titled with the contribution's label
const CARD_FRAMED_SLOTS: ReadonlySet<ComponentSlot> = new Set(['dashboard-widget']);

// throws inside the plugin's error boundary, so a contribution with no component shows the boundary's error box
function MissingComponent({ pluginId }: { pluginId: string }): never {
  throw new Error(`plugin "${pluginId}" contributed no component`);
}

export function PluginSlot(props: Props) {
  const registry = usePluginRegistry();
  const entries = registry.slots.get(props.name) ?? [];

  if (props.name === 'public-navbar') {
    return <PublicNavbarSlotRenderer entries={entries} variant={props.variant} onNavigate={props.onNavigate} />;
  }

  const { name, ...hostProps } = props;
  const region = registry.regions?.get(name);
  if (region !== undefined) {
    return <RegionRenderer region={region} entries={entries} hostProps={hostProps} />;
  }
  return (
    <ComponentSlotRenderer
      entries={entries}
      hostProps={hostProps}
      passPluginId={PASSES_PLUGIN_ID[name]}
      framed={CARD_FRAMED_SLOTS.has(name)}
    />
  );
}

function RegionRenderer({
  region,
  entries,
  hostProps,
}: {
  region: RegionRegistryEntry;
  entries: readonly SlotRegistryEntry[];
  hostProps: Readonly<Record<string, unknown>>;
}) {
  const Region = isSlotComponent(region.region) ? region.region : undefined;
  const contributions = entries.filter(({ pluginId }) => pluginId !== region.pluginId);
  return (
    <PluginErrorBoundary pluginId={region.pluginId}>
      {Region === undefined ? (
        <MissingComponent pluginId={region.pluginId} />
      ) : (
        <Region {...hostProps} pluginId={region.pluginId} contributions={contributions} />
      )}
    </PluginErrorBoundary>
  );
}

function ComponentSlotRenderer({
  entries,
  hostProps,
  passPluginId,
  framed,
}: {
  entries: readonly SlotRegistryEntry[];
  hostProps: Readonly<Record<string, unknown>>;
  passPluginId: boolean;
  framed: boolean;
}) {
  return (
    <>
      {entries.map(({ pluginId, contribution }, index) => {
        const Component =
          isRecord(contribution) && isSlotComponent(contribution.component) ? contribution.component : undefined;
        const body =
          Component === undefined ? (
            <MissingComponent pluginId={pluginId} />
          ) : (
            <Component {...hostProps} {...(passPluginId ? { pluginId } : {})} />
          );
        return (
          <PluginErrorBoundary key={`${pluginId}:${index}`} pluginId={pluginId}>
            {framed ? (
              <WidgetCard pluginId={pluginId} label={isRecord(contribution) ? contribution.label : undefined}>
                {body}
              </WidgetCard>
            ) : (
              body
            )}
          </PluginErrorBoundary>
        );
      })}
    </>
  );
}

function WidgetCard({ pluginId, label, children }: { pluginId: string; label: unknown; children: ReactNode }) {
  return (
    <Card data-plugin-id={pluginId}>
      {typeof label === 'string' && label !== '' ? (
        <CardHeader>
          <CardTitle>{label}</CardTitle>
        </CardHeader>
      ) : null}
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function isPublicNavbarContribution(contribution: unknown): contribution is PublicNavbarContribution {
  return (
    isRecord(contribution) &&
    'to' in contribution &&
    'label' in contribution &&
    !('component' in contribution) &&
    !('section' in contribution)
  );
}

function PublicNavbarSlotRenderer({
  entries,
  variant,
  onNavigate,
}: {
  entries: readonly SlotRegistryEntry[];
  variant: 'desktop' | 'mobile';
  onNavigate?: () => void;
}) {
  const location = useLocation();
  const router = useRouter();

  return (
    <>
      {entries.map((entry) => {
        if (!isPublicNavbarContribution(entry.contribution)) return null;
        const { label, to, external } = entry.contribution;
        const isCurrent = location.pathname === to || location.pathname.startsWith(`${to}/`);
        const className =
          variant === 'desktop'
            ? [
                isCurrent ? 'bg-primary/10 text-primary' : 'bg-transparent',
                'rounded-md px-3 py-2 text-sm font-semibold',
              ].join(' ')
            : [
                'block rounded-md px-3 py-2 text-base font-semibold transition-colors',
                isCurrent ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-white',
              ].join(' ');

        if (external) {
          const href = safeExternalHref(to);
          if (!href) return null;
          return (
            <a
              key={`${entry.pluginId}:${to}`}
              href={href}
              className={className}
              target="_blank"
              rel="noopener noreferrer"
              data-plugin-id={entry.pluginId}
              onClick={onNavigate}
            >
              {label}
            </a>
          );
        }

        const href = safeInternalPath(to);
        if (!href) return null;
        return (
          <a
            key={`${entry.pluginId}:${to}`}
            href={href}
            className={className}
            data-plugin-id={entry.pluginId}
            onClick={(event) => {
              followInternalNavClick(event, href, (next) => {
                onNavigate?.();
                router.history.push(next);
              });
            }}
          >
            {label}
          </a>
        );
      })}
    </>
  );
}
