// the plugin pane shows every fact of one plugin from plain props, and the edit controls on a hub that takes edits.
// the router link, the management routes and the toasts are stubs.
import {
  type AttentionItem,
  attentionItems,
  type AttentionKind,
  pluginDetail,
  type PluginStatus,
  type PluginStatusRow,
} from '@repo/api-client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginRegistry } from '~/plugin-host/registry';

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, params }: { children: ReactNode; params: { pluginId: string } }) => (
    <a href={`/plugins/${params.pluginId}`}>{children}</a>
  ),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('~/lib/api', async () => ({ tsr: (await import('./management-fixture')).tsrStub }));

import { toast } from 'sonner';
import { ChangeSetBar } from '../change-set-bar';
import { type PluginFrontendFacts, pluginFrontendFacts, PluginPane } from '../plugin-pane';
import { SPOKE_PARTS_NOTE } from '../spoke-parts-note';
import { PluginManagementProvider } from '../use-plugin-management';
import { api, hold, MANAGEMENT, PENDING, resetApi, setManagement, setSettings } from './management-fixture';
import { OPERATOR_FILE, STATUS } from './status-fixture';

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
      spokeParts: { zoneController: false, agent: false },
    },
  ],
};

const KEYED_SELECT = 'Provider of hydraos/dns/v1 (eu)';

const KEYED: PluginStatus = {
  ...STATUS,
  bindings: [
    {
      contract: 'hydraos/dns/v1',
      cardinality: 'one-per-key',
      runsOn: 'hub',
      key: 'eu',
      provider: null,
      candidates: ['geocoder-a'],
      reason: 'contest',
      definedBy: 'hydraos',
      slots: [],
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

const NOTE: AttentionItem = {
  kind: 'unbound-provider',
  level: 'note',
  pluginId: 'geocoder-a',
  message: 'geocoder-a provides hydraos/dns/v1, which geocoder-c holds. Its other contributions stay active.',
};

function alertOf(title: string): HTMLElement | null {
  return screen.getByRole('heading', { name: title }).parentElement;
}

function renderPaneWith(attention: AttentionItem[]) {
  render(
    <PluginPane
      pluginId="geocoder-a"
      detail={pluginDetail(STATUS, 'geocoder-a')}
      frontend={NO_FRONTEND}
      attention={attention}
      onSelect={vi.fn()}
    />,
  );
}

function renderManagedPane(pluginId: string, status: PluginStatus = STATUS) {
  render(
    <PluginManagementProvider>
      <PluginPane
        pluginId={pluginId}
        detail={pluginDetail(status, pluginId)}
        frontend={NO_FRONTEND}
        attention={[]}
        onSelect={vi.fn()}
        management={{ onShowPending: vi.fn(), bindings: status.bindings }}
      />
    </PluginManagementProvider>,
  );
}

function withSpokeParts(pluginId: string, spokeParts: PluginStatusRow['spokeParts']): PluginStatus {
  return { ...STATUS, plugins: STATUS.plugins.map((row) => (row.id === pluginId ? { ...row, spokeParts } : row)) };
}

function edit(body: Record<string, unknown>, version = MANAGEMENT.pendingVersion) {
  return { body: { edit: body, version } };
}

async function openTab(name: string) {
  const tab = screen.getByRole('tab', { name });
  fireEvent.click(tab);
  await waitFor(() => expect(tab).toHaveAttribute('aria-selected', 'true'));
}

async function fillGrant(kind: string, value: string) {
  if (kind !== 'gate') {
    fireEvent.click(screen.getByRole('combobox', { name: 'Kind' }));
    fireEvent.keyDown(await screen.findByRole('option', { name: kind }), { key: 'Enter' });
  }
  fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value } });
}

function valueOf(label: string): string | null {
  const term = screen.getAllByRole('term').find((candidate) => candidate.textContent === label);
  if (!term?.nextElementSibling) throw new Error(`no row has the label ${label}`);
  return term.nextElementSibling.textContent;
}

beforeEach(() => {
  resetApi();
  vi.mocked(toast.error).mockReset();
  api.put.mockResolvedValue({ status: 200, body: MANAGEMENT });
});

describe('PluginPane', () => {
  it('names the plugin, its running state, its package and its install place in the header', () => {
    renderPane('geocoder-a');

    expect(screen.getByRole('heading', { name: 'geocoder-a' })).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(
      screen.getByText('@acme/geocoder-a@2.0.0 · installed in operator root · on in operator file'),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Overview', 'Contracts', 'Grants']);
  });

  it('adds the reason of the state to the header of a plugin with no attention item', () => {
    renderManagedPane('geocoder-a');

    expect(
      screen.getByText('@acme/geocoder-a@2.0.0 · installed in operator root · on in operator file'),
    ).toBeInTheDocument();
  });

  it('shows the reason of the state one time only', () => {
    renderPane('geocoder-a');

    expect(screen.getAllByText(/on in operator file/)).toHaveLength(1);
    expect(screen.queryByText('Reason')).not.toBeInTheDocument();
    expect(screen.queryByText('Installed in')).not.toBeInTheDocument();
    expect(screen.queryByText('State')).not.toBeInTheDocument();
  });

  it('lists a History tab only on a hub that takes plugin config edits', async () => {
    renderManagedPane('geocoder-a');

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Overview',
      'Contracts',
      'Grants',
      'History',
    ]);
    await openTab('History');
    expect(screen.getByRole('button', { name: 'Roll back to revision 11' })).toBeInTheDocument();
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

  it('shows each attention item of the plugin as an alert above the tabs', () => {
    renderPane('geocoder-a');

    expect(alertOf('Error')).toHaveTextContent('Errorgeocoder-a declares db:full, which no layer grants.');
    expect(alertOf('Error')).toHaveAttribute('role', 'alert');
    expect(alertOf('Warning')).toHaveTextContent('Warninggeocoder-a does not read these settings: legacyUrl.');
    expect(alertOf('Warning')).toHaveAttribute('role', 'status');
    expect(screen.queryByText(/geocoder-b is off/)).not.toBeInTheDocument();
  });

  it('titles a note with its level and does not announce it as an alert', () => {
    renderPaneWith([NOTE]);

    expect(alertOf('Note')).toHaveTextContent(`Note${NOTE.message}`);
    expect(alertOf('Note')).toHaveAttribute('role', 'status');
  });

  it('keeps the reason of the state in the header when the attention items are notes only', () => {
    renderPaneWith([NOTE]);

    expect(
      screen.getByText('@acme/geocoder-a@2.0.0 · installed in operator root · on in operator file'),
    ).toBeInTheDocument();
  });

  it.each<AttentionKind>(['missing-grant', 'ignored-settings', 'notice'])(
    'keeps the reason of the state in the header beside an attention item of kind %s',
    (kind) => {
      renderPaneWith([{ kind, level: 'warning', pluginId: 'geocoder-a', message: 'geocoder-a needs a look.' }]);

      expect(
        screen.getByText('@acme/geocoder-a@2.0.0 · installed in operator root · on in operator file'),
      ).toBeInTheDocument();
    },
  );

  it.each<AttentionKind>(['not-configured', 'load-failed'])(
    'leaves the reason out of the header when an attention item of kind %s already states it',
    (kind) => {
      renderPaneWith([NOTE, { kind, level: 'warning', pluginId: 'geocoder-a', message: 'geocoder-a is off.' }]);

      expect(screen.getByText('@acme/geocoder-a@2.0.0 · installed in operator root')).toBeInTheDocument();
    },
  );

  it('shows the reason of a plugin that is off in its warning only', () => {
    renderPane('geocoder-b');

    expect(screen.getAllByText(/not configured: token/)).toHaveLength(1);
    expect(alertOf('Warning')).toHaveTextContent('geocoder-b is off: not configured: token.');
  });

  it('shows the setting sources and the frontend facts on the overview tab', () => {
    renderPane('geocoder-a', {
      rootPage: { label: 'Geocoder', audience: 'tenant' },
      slotIds: ['nav.main', 'server.tabs'],
    });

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

  it('says so when a plugin has no settings and no grants, and shows that it does not run', async () => {
    renderPane('geocoder-b');

    expect(screen.getByText('Not running')).toBeInTheDocument();
    expect(screen.getByText('No settings.')).toBeInTheDocument();
    expect(valueOf('Root page')).toBe('—');

    await openTab('Grants');
    expect(screen.getByText('This plugin has no grants.')).toBeInTheDocument();
  });

  it('names an id that the hub does not hold and still clears the selection', () => {
    const onSelect = renderPane('missing');

    expect(screen.getByText('This hub has no plugin with the id missing.')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All plugins' }));

    expect(onSelect).toHaveBeenCalledWith(undefined);
  });
});

describe('PluginPane on a hub that takes plugin config edits', () => {
  const GRANT = 'csp:https://geo.example';

  it('the enable switch sends an enabled edit', async () => {
    renderManagedPane('geocoder-b');

    const toggle = screen.getByRole('switch', { name: 'Enabled geocoder-b' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(edit({ kind: 'enabled', package: '@acme/geocoder-b', value: true })),
    );
  });

  it('the enable switch has a visible label and the badge names the running state', () => {
    renderManagedPane('geocoder-b');

    expect(screen.getByText('Enabled').tagName).toBe('LABEL');
    expect(screen.getByRole('switch', { name: 'Enabled geocoder-b' })).toBeInTheDocument();
    expect(screen.getByText('Not running')).toBeInTheDocument();
    expect(screen.queryByText('Disabled')).not.toBeInTheDocument();
  });

  it('the enable switch shows the state of a pending change', () => {
    setManagement({
      ...MANAGEMENT,
      pending: {
        version: 3,
        baseRevision: 12,
        edits: [{ kind: 'enabled', package: '@acme/geocoder-b', value: true }],
        changes: [{ area: 'enabled', subject: '@acme/geocoder-b', after: true }],
        authors: [],
      },
    });

    renderManagedPane('geocoder-b');

    expect(screen.getByRole('switch', { name: 'Enabled geocoder-b' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Pending change')).toBeInTheDocument();
  });

  it('the enable switch shows the applied layer and a toggle changes it', async () => {
    setManagement({
      ...MANAGEMENT,
      layer: { ...MANAGEMENT.layer, plugins: [{ package: '@acme/geocoder-b', enabled: true, settings: {} }] },
    });

    renderManagedPane('geocoder-b');
    const toggle = screen.getByRole('switch', { name: 'Enabled geocoder-b' });

    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Waits for restart')).toBeInTheDocument();
    expect(screen.getByText('Not running')).toBeInTheDocument();
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(edit({ kind: 'enabled', package: '@acme/geocoder-b', value: false })),
    );
  });

  it('the enable switch shows the running state under a pending removal of the layer value', () => {
    setManagement({
      ...MANAGEMENT,
      layer: { ...MANAGEMENT.layer, plugins: [{ package: '@acme/geocoder-b', enabled: true, settings: {} }] },
      pending: {
        version: 3,
        baseRevision: 12,
        edits: [{ kind: 'enabled', package: '@acme/geocoder-b', value: null }],
        changes: [{ area: 'enabled', subject: '@acme/geocoder-b', before: true }],
        authors: [],
      },
    });

    renderManagedPane('geocoder-b');

    expect(screen.getByRole('switch', { name: 'Enabled geocoder-b' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Pending removal')).toBeInTheDocument();
  });

  it('the contracts tab shows the provider of the applied layer and sends a pick of the booted one', async () => {
    setManagement({
      ...MANAGEMENT,
      layer: { ...MANAGEMENT.layer, bind: { 'hydraos/geocoder/v1': 'geocoder-c' } },
    });

    renderManagedPane('geocoder-a');
    await openTab('Contracts');
    const select = screen.getByRole('combobox', { name: 'Provider of hydraos/geocoder/v1' });

    expect(select).toHaveTextContent('geocoder-c');
    expect(screen.getByText('Waits for restart')).toBeInTheDocument();
    fireEvent.click(select);
    fireEvent.keyDown(await screen.findByRole('option', { name: 'geocoder-a' }), { key: 'Enter' });

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'bind', contract: 'hydraos/geocoder/v1', plugin: 'geocoder-a' }),
      ),
    );
  });

  it('an edit sends the version of the pending change set that it read', async () => {
    setManagement({ ...MANAGEMENT, pending: PENDING });

    renderManagedPane('geocoder-a');
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled geocoder-a' }));

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'enabled', package: '@acme/geocoder-a', value: false }, PENDING.version),
      ),
    );
  });

  it('a write from one control disables every control of the pane and the change set bar', async () => {
    setManagement({
      ...MANAGEMENT,
      pending: PENDING,
      layer: { ...MANAGEMENT.layer, grants: { 'geocoder-a': ['gate:maps'] } },
    });
    setSettings({
      pluginId: 'geocoder-a',
      enabled: true,
      hasSchema: true,
      fields: [
        {
          key: 'region',
          kind: 'string',
          secret: false,
          needsGrantsWrite: false,
          required: false,
          set: true,
          source: OPERATOR_FILE,
          value: 'eu',
        },
      ],
      ignoredSettings: [],
    });
    const stored = hold(api.put, { status: 200, body: MANAGEMENT });
    render(
      <PluginManagementProvider>
        <ChangeSetBar open={false} onOpenChange={vi.fn()} rows={STATUS.plugins} />
        <PluginPane
          pluginId="geocoder-a"
          detail={pluginDetail(STATUS, 'geocoder-a')}
          frontend={NO_FRONTEND}
          attention={[]}
          onSelect={vi.fn()}
          management={{ onShowPending: vi.fn(), bindings: STATUS.bindings }}
        />
      </PluginManagementProvider>,
    );
    const toggle = screen.getByRole('switch', { name: 'Enabled geocoder-a' });
    expect(screen.getByRole('button', { name: 'Check' })).toBeEnabled();

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByRole('button', { name: 'Check' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'region' })).toBeDisabled();
    await openTab('Contracts');
    expect(screen.getByRole('combobox', { name: 'Provider of hydraos/geocoder/v1' })).toBeDisabled();
    await openTab('Grants');
    expect(screen.getByRole('combobox', { name: 'Kind' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Value' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add grant' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove gate:maps' })).toBeDisabled();

    stored();

    await waitFor(() => expect(toggle).not.toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByRole('button', { name: 'Check' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add grant' })).toBeEnabled();
  });

  it('the enable switch is disabled when an overlay variable sets it', () => {
    setManagement({
      ...MANAGEMENT,
      locks: [{ area: 'enabled', subject: '@acme/geocoder-a', source: 'HYDRAOS_PLUGIN_GEOCODER_A_ENABLED' }],
    });

    renderManagedPane('geocoder-a');
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled geocoder-a' }));

    expect(screen.getByRole('switch', { name: 'Enabled geocoder-a' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Set by HYDRAOS_PLUGIN_GEOCODER_A_ENABLED')).toBeInTheDocument();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('shows an editor per setting key on the overview tab', () => {
    setSettings({
      pluginId: 'geocoder-a',
      enabled: true,
      hasSchema: true,
      fields: [
        {
          key: 'region',
          kind: 'string',
          secret: false,
          needsGrantsWrite: false,
          required: false,
          set: true,
          source: OPERATOR_FILE,
          value: 'eu',
        },
      ],
      ignoredSettings: [],
    });

    renderManagedPane('geocoder-a');

    expect(screen.getByRole('textbox', { name: 'region' })).toHaveValue('eu');
  });

  it('the contracts tab sends a bind edit', async () => {
    renderManagedPane('geocoder-a');
    await openTab('Contracts');

    const select = screen.getByRole('combobox', { name: 'Provider of hydraos/geocoder/v1' });
    expect(select).toHaveTextContent('geocoder-a');
    fireEvent.click(select);
    fireEvent.keyDown(await screen.findByRole('option', { name: 'geocoder-c' }), { key: 'Enter' });

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'bind', contract: 'hydraos/geocoder/v1', plugin: 'geocoder-c' }),
      ),
    );
  });

  it('the contracts tab sends the key of a keyed contract', async () => {
    renderManagedPane('geocoder-a', KEYED);
    await openTab('Contracts');
    const select = screen.getByRole('combobox', { name: KEYED_SELECT });

    expect(select).toBeEnabled();
    fireEvent.click(select);
    fireEvent.keyDown(await screen.findByRole('option', { name: 'geocoder-a' }), { key: 'Enter' });

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'bind', contract: 'hydraos/dns/v1', key: 'eu', plugin: 'geocoder-a' }),
      ),
    );
  });

  it('the contracts tab offers no keyed bind edit on a contract that the layer binds with no key', async () => {
    setManagement({ ...MANAGEMENT, layer: { ...MANAGEMENT.layer, bind: { 'hydraos/dns/v1': 'geocoder-a' } } });

    renderManagedPane('geocoder-a', KEYED);
    await openTab('Contracts');

    expect(screen.getByRole('combobox', { name: KEYED_SELECT })).toBeDisabled();
  });

  it('the contracts tab offers no keyed bind edit while a bind with no key is pending', async () => {
    setManagement({
      ...MANAGEMENT,
      pending: {
        version: 2,
        baseRevision: 12,
        edits: [{ kind: 'bind', contract: 'hydraos/dns/v1', plugin: 'geocoder-a' }],
        changes: [{ area: 'bind', subject: 'hydraos/dns/v1', after: 'geocoder-a' }],
        authors: [],
      },
    });

    renderManagedPane('geocoder-a', KEYED);
    await openTab('Contracts');

    expect(screen.getByRole('combobox', { name: KEYED_SELECT })).toBeDisabled();
  });

  it('the provider select is disabled when an overlay variable sets the binding', async () => {
    setManagement({
      ...MANAGEMENT,
      locks: [{ area: 'bind', subject: 'hydraos/geocoder/v1', source: 'HYDRAOS_BIND' }],
    });

    renderManagedPane('geocoder-a');
    await openTab('Contracts');

    expect(screen.getByRole('combobox', { name: 'Provider of hydraos/geocoder/v1' })).toBeDisabled();
    expect(screen.getByText('Set by HYDRAOS_BIND')).toBeInTheDocument();
  });

  it('the provider select shows the provider of a pending change', async () => {
    setManagement({
      ...MANAGEMENT,
      pending: {
        version: 2,
        baseRevision: 12,
        edits: [{ kind: 'bind', contract: 'hydraos/geocoder/v1', plugin: 'geocoder-c' }],
        changes: [{ area: 'bind', subject: 'hydraos/geocoder/v1', before: 'geocoder-a', after: 'geocoder-c' }],
        authors: [],
      },
    });

    renderManagedPane('geocoder-a');
    await openTab('Contracts');

    expect(screen.getByRole('combobox', { name: 'Provider of hydraos/geocoder/v1' })).toHaveTextContent('geocoder-c');
    expect(screen.getByText('Pending change')).toBeInTheDocument();
  });

  it('a plugin that is no candidate of a contract has no provider select', async () => {
    renderManagedPane('geocoder-b');
    await openTab('Contracts');

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('a contract that every candidate holds has no provider select', async () => {
    const [row] = KEYED.bindings;

    renderManagedPane('geocoder-a', { ...STATUS, bindings: [{ ...row, cardinality: 'many', key: undefined }] });
    await openTab('Contracts');

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('the grants tab adds and removes a database grant', async () => {
    setManagement({ ...MANAGEMENT, layer: { ...MANAGEMENT.layer, grants: { 'geocoder-a': ['gate:maps'] } } });

    renderManagedPane('geocoder-a');
    await openTab('Grants');
    await fillGrant('db', '  full  ');
    fireEvent.click(screen.getByRole('button', { name: 'Add grant' }));

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'grant', pluginId: 'geocoder-a', item: 'db:full', granted: true }),
      ),
    );
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue(''));
    expect(screen.getByRole('combobox', { name: 'Kind' })).toHaveTextContent('db');

    const remove = screen.getByRole('button', { name: 'Remove gate:maps' });
    expect(remove).toHaveTextContent(/^Remove$/);
    fireEvent.click(remove);

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'grant', pluginId: 'geocoder-a', item: 'gate:maps', granted: false }),
      ),
    );
  });

  it('the grants tab keeps the typed value when the hub refuses the add', async () => {
    api.put.mockRejectedValue({ status: 403, body: { message: 'Missing the permission plugin-grants:write.' } });

    renderManagedPane('geocoder-a');
    await openTab('Grants');
    await fillGrant('db', 'full');
    fireEvent.click(screen.getByRole('button', { name: 'Add grant' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Missing the permission plugin-grants:write.'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add grant' })).toBeEnabled());
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('full');
  });

  it('the grants tab shows a pending add as a granted item with a remove action', async () => {
    setManagement({
      ...MANAGEMENT,
      pending: {
        version: 2,
        baseRevision: 12,
        edits: [{ kind: 'grant', pluginId: 'geocoder-a', item: 'db:full', granted: true }],
        changes: [{ area: 'grant', subject: 'geocoder-a', key: 'db:full', after: true }],
        authors: [],
      },
    });

    renderManagedPane('geocoder-a');
    await openTab('Grants');

    expect(valueOf('db:full')).toContain('Pending change');
    expect(screen.getByRole('button', { name: 'Remove db:full' })).toBeEnabled();
    expect(screen.queryByText('Not granted')).not.toBeInTheDocument();
  });

  it('the grants tab marks a pending removal and offers no second removal', async () => {
    setManagement({
      ...MANAGEMENT,
      layer: { ...MANAGEMENT.layer, grants: { 'geocoder-a': [GRANT] } },
      pending: {
        version: 2,
        baseRevision: 12,
        edits: [{ kind: 'grant', pluginId: 'geocoder-a', item: GRANT, granted: false }],
        changes: [{ area: 'grant', subject: 'geocoder-a', key: GRANT, before: true }],
        authors: [],
      },
    });

    renderManagedPane('geocoder-a');
    await openTab('Grants');

    expect(valueOf(GRANT)).toContain('Pending removal');
    expect(screen.queryByRole('button', { name: `Remove ${GRANT}` })).not.toBeInTheDocument();
    expect(valueOf('Not granted')).toBe('db:full');
  });

  it('the grants tab refuses to add an item that an overlay variable grants', async () => {
    setManagement({
      ...MANAGEMENT,
      locks: [{ area: 'grant', subject: 'geocoder-a', key: 'db:full', source: 'HYDRAOS_PLUGIN_GEOCODER_A_GRANTS' }],
    });

    renderManagedPane('geocoder-a');
    await openTab('Grants');
    await fillGrant('db', 'full');
    fireEvent.click(screen.getByRole('button', { name: 'Add grant' }));

    expect(
      await screen.findByText('The environment variable HYDRAOS_PLUGIN_GEOCODER_A_GRANTS already grants this item.'),
    ).toBeInTheDocument();
    expect(api.put).not.toHaveBeenCalled();
  });

  it.each(['a b', 'a,b', 'a;b'])('the grants tab refuses the value %s and sends nothing', async (value) => {
    renderManagedPane('geocoder-a');
    await openTab('Grants');
    await fillGrant('gate', value);
    fireEvent.click(screen.getByRole('button', { name: 'Add grant' }));

    expect(await screen.findByText('A value has no space, comma or semicolon.')).toBeInTheDocument();
    expect(api.put).not.toHaveBeenCalled();
  });

  it.each(['', '   '])('the grants tab asks for a value in place of "%s" and sends nothing', async (value) => {
    renderManagedPane('geocoder-a');
    await openTab('Grants');
    await fillGrant('gate', value);
    fireEvent.click(screen.getByRole('button', { name: 'Add grant' }));

    expect(await screen.findByText('Enter a value.')).toBeInTheDocument();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('the grants tab offers the five grant kinds', async () => {
    renderManagedPane('geocoder-a');
    await openTab('Grants');
    fireEvent.click(screen.getByRole('combobox', { name: 'Kind' }));

    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['gate', 'csp', 'db', 'route', 'csp-staff']);
  });

  it.each([
    ['gate', 'maps'],
    ['csp', 'https://geo.example'],
    ['db', 'full'],
    ['route', '/geo'],
    ['csp-staff', 'https://geo.example'],
  ])('the grants tab sends the kind %s and the value %s as one item', async (kind, value) => {
    renderManagedPane('geocoder-a');
    await openTab('Grants');
    await fillGrant(kind, value);
    fireEvent.click(screen.getByRole('button', { name: 'Add grant' }));

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(
        edit({ kind: 'grant', pluginId: 'geocoder-a', item: `${kind}:${value}`, granted: true }),
      ),
    );
  });

  it('a grant of a lower layer has no remove action', async () => {
    renderManagedPane('geocoder-a');
    await openTab('Grants');

    expect(valueOf(GRANT)).toBe('@hydrahost/preset-recommended');
    expect(screen.queryByRole('button', { name: `Remove ${GRANT}` })).not.toBeInTheDocument();
  });

  it('a grant lock matches the plugin id and the item', async () => {
    setManagement({
      ...MANAGEMENT,
      layer: { ...MANAGEMENT.layer, grants: { 'geocoder-a': [GRANT, 'gate:maps', 'gate:tiles'] } },
      locks: [
        { area: 'grant', subject: 'geocoder-a', key: GRANT, source: 'HYDRAOS_PLUGIN_GEOCODER_A_GRANTS' },
        { area: 'grant', subject: 'geocoder-b', key: 'gate:maps', source: 'HYDRAOS_PLUGIN_GEOCODER_B_GRANTS' },
      ],
    });

    renderManagedPane('geocoder-a');
    await openTab('Grants');

    expect(valueOf(GRANT)).toContain('Set by HYDRAOS_PLUGIN_GEOCODER_A_GRANTS');
    expect(screen.queryByRole('button', { name: `Remove ${GRANT}` })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove gate:maps' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Remove gate:tiles' })).toBeEnabled();
    expect(valueOf('gate:maps')).not.toContain('Set by');
  });

  it('the grants tab is read-only without the grants permission', async () => {
    setManagement({
      ...MANAGEMENT,
      canWriteGrants: false,
      layer: { ...MANAGEMENT.layer, grants: { 'geocoder-a': [GRANT] } },
    });

    renderManagedPane('geocoder-a');
    await openTab('Grants');

    const panel = screen.getByRole('tabpanel');
    expect(valueOf(GRANT)).toBe('@hydrahost/preset-recommended');
    expect(within(panel).queryByRole('button')).not.toBeInTheDocument();
    expect(within(panel).queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows the read-only page without the config write permission', async () => {
    setManagement({ ...MANAGEMENT, canWriteConfig: false });

    renderManagedPane('geocoder-a');

    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(valueOf('apiKey')).toBe('env:GEOCODER_KEY');
    await openTab('Contracts');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await openTab('Grants');
    expect(within(screen.getByRole('tabpanel')).queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows the read-only settings when management is off', async () => {
    setSettings({
      pluginId: 'geocoder-a',
      enabled: true,
      hasSchema: true,
      fields: [
        {
          key: 'region',
          kind: 'string',
          secret: false,
          needsGrantsWrite: false,
          required: false,
          set: true,
          source: OPERATOR_FILE,
          value: 'eu',
        },
      ],
      ignoredSettings: [],
    });

    renderPane('geocoder-a');

    expect(screen.getAllByRole('definition').map((value) => value.textContent)).toContain(`eu${OPERATOR_FILE}`);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(api.managementQueries).toBe(0);
    await openTab('Contracts');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await openTab('Grants');
    expect(within(screen.getByRole('tabpanel')).queryByRole('button')).not.toBeInTheDocument();
  });

  it.each([
    ['a zone controller part', { zoneController: true, agent: false }],
    ['an agent part', { zoneController: false, agent: true }],
    ['both parts', { zoneController: true, agent: true }],
  ])('shows the fixed note about the other parts for a plugin with %s', (_name, spokeParts) => {
    renderManagedPane('geocoder-a', withSpokeParts('geocoder-a', spokeParts));

    expect(screen.getByText(SPOKE_PARTS_NOTE)).toBeInTheDocument();
    expect(SPOKE_PARTS_NOTE).toContain('BRIDGE_PLUGIN_<ID>_ENABLED');
    expect(SPOKE_PARTS_NOTE).toContain('controls only the hub part');
  });

  it('shows no note about the other parts for a plugin that has only a hub part', () => {
    renderManagedPane('geocoder-a');

    expect(screen.queryByText(/controls only the hub part/)).not.toBeInTheDocument();
  });

  it('shows no note about the other parts on a hub that takes no edits', () => {
    const status = withSpokeParts('geocoder-a', { zoneController: true, agent: false });
    render(
      <PluginPane
        pluginId="geocoder-a"
        detail={pluginDetail(status, 'geocoder-a')}
        frontend={NO_FRONTEND}
        attention={[]}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.queryByText(/controls only the hub part/)).not.toBeInTheDocument();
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
