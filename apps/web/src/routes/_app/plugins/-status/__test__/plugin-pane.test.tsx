// the plugin pane shows every fact of one plugin from plain props. the router link is a stub.
import { attentionItems, pluginDetail, type PluginStatus } from '@repo/api-client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { PluginRegistry } from '~/plugin-host/registry';

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, params }: { children: ReactNode; params: { pluginId: string } }) => (
    <a href={`/plugins/${params.pluginId}`}>{children}</a>
  ),
}));

import { type PluginFrontendFacts, pluginFrontendFacts, PluginPane } from '../plugin-pane';
import { STATUS } from './status-fixture';

const NO_FRONTEND: PluginFrontendFacts = { slotIds: [] };

const WITH_CANDIDATE: PluginStatus = {
  ...STATUS,
  plugins: [
    ...STATUS.plugins,
    {
      id: 'geocoder-c',
      package: '@acme/geocoder-c',
      version: '0.1.0',
      installedIn: 'hub',
      enabled: true,
      reason: 'default-on',
      settingSources: {},
      ignoredSettings: [],
    },
  ],
};

function renderPane(pluginId: string, frontend: PluginFrontendFacts = NO_FRONTEND, status: PluginStatus = STATUS) {
  const onSelect = vi.fn();
  render(
    <PluginPane
      pluginId={pluginId}
      detail={pluginDetail(status, pluginId)}
      frontend={frontend}
      attention={attentionItems(status).filter((item) => item.pluginId === pluginId)}
      onSelect={onSelect}
    />,
  );
  return onSelect;
}

async function openTab(name: string) {
  const tab = screen.getByRole('tab', { name });
  fireEvent.click(tab);
  await waitFor(() => expect(tab).toHaveAttribute('aria-selected', 'true'));
}

function valueOf(label: string): string | null {
  const term = screen.getAllByRole('term').find((candidate) => candidate.textContent === label);
  if (!term?.nextElementSibling) throw new Error(`no row has the label ${label}`);
  return term.nextElementSibling.textContent;
}

describe('PluginPane', () => {
  it('names the plugin, its state, its package and the reason of the state in the header', () => {
    renderPane('geocoder-a');

    expect(screen.getByRole('heading', { name: 'geocoder-a' })).toBeInTheDocument();
    expect(screen.getByText('Enabled')).toBeInTheDocument();
    expect(screen.getByText('@acme/geocoder-a@2.0.0 · on in operator file')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Overview', 'Contracts', 'Grants']);
  });

  it('starts on the first tab when another plugin is selected', async () => {
    const paneOf = (pluginId: string) => (
      <PluginPane
        pluginId={pluginId}
        detail={pluginDetail(STATUS, pluginId)}
        frontend={NO_FRONTEND}
        attention={[]}
        onSelect={vi.fn()}
      />
    );
    const { rerender } = render(paneOf('geocoder-a'));
    await openTab('Contracts');

    rerender(paneOf('geocoder-b'));

    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Contracts' })).toHaveAttribute('aria-selected', 'false');
  });

  it('shows the attention items of the plugin above the tabs', () => {
    renderPane('geocoder-a');

    expect(screen.getByText('geocoder-a declares db:full, which no layer grants.')).toBeInTheDocument();
    expect(screen.getByText('geocoder-a does not read these settings: legacyUrl.')).toBeInTheDocument();
    expect(screen.queryByText(/geocoder-b is off/)).not.toBeInTheDocument();
  });

  it('shows the install place, the setting sources and the frontend facts on the overview tab', () => {
    renderPane('geocoder-a', { rootPage: { label: 'Geocoder', audience: 'tenant' }, slotIds: ['nav.main', 'server.tabs'] });

    expect(valueOf('Installed in')).toBe('operator root');
    expect(valueOf('apiKey')).toBe('env:GEOCODER_KEY');
    expect(valueOf('Not read by the plugin')).toBe('legacyUrl');
    expect(screen.getByRole('link', { name: 'Geocoder (tenant)' })).toHaveAttribute('href', '/plugins/geocoder-a');
    expect(valueOf('Slots')).toBe('nav.main, server.tabs');
  });

  it('shows the contracts and the grants of the plugin on their tabs', async () => {
    renderPane('geocoder-a');

    await openTab('Contracts');
    expect(valueOf('Provides')).toBe('hydraos/geocoder/v1');
    expect(valueOf('Holds')).toBe('hydraos/geocoder/v1');
    expect(valueOf('Defines')).toBe('—');

    await openTab('Grants');
    expect(valueOf('csp:https://geo.example')).toBe('@hydrahost/preset-recommended');
    expect(valueOf('Not granted')).toBe('db:full');
  });

  it('selects the plugin that holds a contract which this plugin only provides', async () => {
    const onSelect = renderPane('geocoder-c', NO_FRONTEND, WITH_CANDIDATE);

    await openTab('Contracts');
    fireEvent.click(screen.getByRole('button', { name: 'geocoder-a' }));

    expect(onSelect).toHaveBeenCalledWith('geocoder-a');
  });

  it('says so when a plugin has no settings and no capability, and shows a disabled state', async () => {
    renderPane('geocoder-b');

    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.getByText('No settings.')).toBeInTheDocument();
    expect(valueOf('Root page')).toBe('—');

    await openTab('Grants');
    expect(screen.getByText('No capability.')).toBeInTheDocument();
  });

  it('names an id that the hub does not hold and still clears the selection', () => {
    const onSelect = renderPane('missing');

    expect(screen.getByText('This hub has no plugin with the id missing.')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All plugins' }));

    expect(onSelect).toHaveBeenCalledWith(undefined);
  });
});

describe('pluginFrontendFacts', () => {
  it('reads the root page and the slot ids of one plugin from the registry', () => {
    const registry: PluginRegistry = {
      slots: new Map([
        ['server.tabs', [{ pluginId: 'geocoder-a', contribution: {} }]],
        [
          'nav.main',
          [
            { pluginId: 'other', contribution: {} },
            { pluginId: 'geocoder-a', contribution: {} },
          ],
        ],
        ['zone.tabs', [{ pluginId: 'other', contribution: {} }]],
      ]),
      routes: new Map([
        [
          'geocoder-a',
          {
            pluginId: 'geocoder-a',
            route: { label: 'Geocoder', component: () => null },
            table: [],
            audience: 'tenant',
          },
        ],
      ]),
      publicRoutes: [],
    };

    expect(pluginFrontendFacts(registry, 'geocoder-a')).toEqual({
      rootPage: { label: 'Geocoder', audience: 'tenant' },
      slotIds: ['nav.main', 'server.tabs'],
    });
    expect(pluginFrontendFacts(registry, 'geocoder-b')).toEqual({ rootPage: undefined, slotIds: [] });
  });
});
