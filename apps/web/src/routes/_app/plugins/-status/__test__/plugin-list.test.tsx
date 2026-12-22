// the plugin list groups the plugins by attention and state, filters them and reports the selection.
import { attentionItems, pluginWhy, type PluginStatus, type PluginStatusRow } from '@repo/api-client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PluginList } from '../plugin-list';
import { OPERATOR_FILE, STATUS } from './status-fixture';

const MAILER: PluginStatusRow = {
  id: 'mailer',
  package: '@acme/mailer',
  version: '1.0.0',
  installedIn: 'hub',
  enabled: true,
  reason: 'default-on',
  settingSources: {},
  ignoredSettings: [],
  spokeParts: { zoneController: false, agent: false },
};

const PAGER: PluginStatusRow = {
  id: 'pager',
  package: '@acme/pager',
  version: '1.0.0',
  installedIn: 'hub',
  enabled: false,
  reason: 'layer-off',
  layer: OPERATOR_FILE,
  settingSources: {},
  ignoredSettings: [],
  spokeParts: { zoneController: false, agent: false },
};

const FOUR: PluginStatus = { ...STATUS, plugins: [...STATUS.plugins, MAILER, PAGER] };

function renderList(selectedId?: string) {
  const onSelect = vi.fn();
  render(
    <PluginList
      rows={FOUR.plugins}
      layers={FOUR.configLayers}
      attention={attentionItems(FOUR)}
      selectedId={selectedId}
      onSelect={onSelect}
    />,
  );
  return onSelect;
}

function group(name: string) {
  return within(screen.getByRole('region', { name }));
}

describe('PluginList', () => {
  it('puts a plugin with an error or a warning in the attention group and the others by state', () => {
    renderList();

    expect(screen.getByRole('heading', { name: 'Needs attention · 2' })).toBeInTheDocument();
    expect(group('Needs attention').getByRole('button', { name: /^geocoder-a/ })).toHaveTextContent('2');
    expect(group('Needs attention').getByRole('button', { name: /^geocoder-b/ })).toHaveTextContent('1');
    expect(group('Enabled').getByRole('button', { name: /^mailer/ })).toBeInTheDocument();
    expect(group('Disabled').getByRole('button', { name: /^pager/ })).toBeInTheDocument();
  });

  it('shows the reason of the state for a disabled plugin only', () => {
    renderList();

    expect(group('Disabled').getByRole('button', { name: /^pager/ })).toHaveTextContent(
      pluginWhy(PAGER, FOUR.configLayers),
    );
    expect(group('Enabled').getByRole('button', { name: /^mailer/ })).toHaveTextContent(/^mailer$/);
  });

  it('marks the overview as current when no plugin is selected', () => {
    renderList();

    expect(screen.getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: /^mailer/ })).not.toHaveAttribute('aria-current');
  });

  it('marks the selected plugin as current and reports a new selection', () => {
    const onSelect = renderList('mailer');

    expect(screen.getByRole('button', { name: /^mailer/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Overview' })).not.toHaveAttribute('aria-current');

    fireEvent.click(screen.getByRole('button', { name: /^pager/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));

    expect(onSelect.mock.calls).toEqual([['pager'], [undefined]]);
  });

  it('keeps the plugins whose id or package holds the filter text and drops an empty group', () => {
    renderList();

    fireEvent.change(screen.getByRole('textbox', { name: 'Filter plugins' }), { target: { value: '@ACME/MAIL' } });

    expect(screen.getByRole('button', { name: /^mailer/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^pager/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Needs attention' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Overview' })).toBeInTheDocument();
  });

  it('says so when no plugin matches the filter', () => {
    renderList();

    fireEvent.change(screen.getByRole('textbox', { name: 'Filter plugins' }), { target: { value: 'zzz' } });

    expect(screen.getByText('No plugin matches the filter.')).toBeInTheDocument();
  });
});
