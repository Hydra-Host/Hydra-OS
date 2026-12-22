// the settings section shows each setting of one plugin with its source, read-only, and no value of a secret one.
// the settings query is a stub.
import type { PluginSettingsDocument } from '@repo/api-client';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(
  (): {
    query: { data?: { status: number; body?: unknown }; isPending: boolean; isError: boolean };
    requests: unknown[];
  } => ({ query: { isPending: true, isError: false }, requests: [] }),
);

vi.mock('~/lib/api', () => ({
  tsr: {
    getPluginSettings: {
      useQuery: (request: unknown) => {
        state.requests.push(request);
        return state.query;
      },
    },
  },
}));

import { DetailSettings } from '../detail-settings';
import { OPERATOR_FILE } from './status-fixture';

const DOCUMENT: PluginSettingsDocument = {
  pluginId: 'geocoder-a',
  enabled: true,
  hasSchema: true,
  fields: [
    {
      key: 'apiKey',
      kind: 'string',
      needsGrantsWrite: false,
      required: false,
      secret: true,
      set: true,
      source: 'env:GEOCODER_KEY',
    },
    { key: 'token', kind: 'string', needsGrantsWrite: false, required: false, secret: true, set: false },
    {
      key: 'region',
      kind: 'string',
      needsGrantsWrite: false,
      required: false,
      description: 'Region of the service.',
      secret: false,
      set: true,
      source: OPERATOR_FILE,
      value: 'eu',
    },
    { key: 'retries', kind: 'number', needsGrantsWrite: false, required: false, secret: false, set: true, value: 3 },
    {
      key: 'hosts',
      kind: 'json',
      needsGrantsWrite: false,
      required: false,
      secret: false,
      set: true,
      source: OPERATOR_FILE,
      value: ['a', 'b'],
    },
    { key: 'note', kind: 'string', needsGrantsWrite: false, required: false, secret: false, set: false },
  ],
  ignoredSettings: ['legacyUrl'],
};

function show(body: PluginSettingsDocument) {
  state.query = { data: { status: 200, body }, isPending: false, isError: false };
  return render(<DetailSettings pluginId={body.pluginId} settings={[]} ignored={[]} />);
}

function valueOf(label: string): string | null {
  return screen.getByText(label, { selector: '[role="term"]' }).nextElementSibling?.textContent ?? null;
}

function termOf(key: string): HTMLElement {
  return screen.getByText(key, { selector: 'dt' });
}

function settingOf(key: string): string | null {
  return termOf(key).nextElementSibling?.textContent ?? null;
}

beforeEach(() => {
  state.query = { isPending: true, isError: false };
  state.requests = [];
});

describe('DetailSettings', () => {
  it('asks the hub for the settings of the plugin', () => {
    show(DOCUMENT);

    expect(state.requests[0]).toEqual({
      queryKey: ['plugins', 'settings', 'geocoder-a'],
      queryData: { params: { pluginId: 'geocoder-a' } },
    });
  });

  it('shows the value and the source of a plain setting', () => {
    show(DOCUMENT);

    expect(settingOf('region')).toBe(`eu${OPERATOR_FILE}`);
    expect(settingOf('retries')).toBe('3default');
    expect(settingOf('hosts')).toBe(`["a","b"]${OPERATOR_FILE}`);
    expect(settingOf('note')).toBe('Not setdefault');
  });

  it('shows a secret setting as secret with its source and whether it is set', () => {
    show(DOCUMENT);

    expect(settingOf('apiKey')).toBe('Secret, setenv:GEOCODER_KEY');
    expect(settingOf('token')).toBe('Secret, not setdefault');
  });

  it('never renders a value that a secret field carries by mistake', () => {
    show({
      ...DOCUMENT,
      fields: [
        {
          key: 'apiKey',
          kind: 'string',
          needsGrantsWrite: false,
          required: false,
          secret: true,
          set: true,
          value: 's3cret',
        },
      ],
    });

    expect(document.body.textContent).not.toContain('s3cret');
  });

  it('says so when the hub removed the credentials of a URL value', () => {
    show({
      ...DOCUMENT,
      fields: [
        {
          key: 'url',
          kind: 'string',
          needsGrantsWrite: false,
          required: false,
          secret: false,
          set: true,
          source: OPERATOR_FILE,
          value: 'redis://redis.example.test:6379/0',
          credentialsRemoved: true,
        },
        {
          key: 'region',
          kind: 'string',
          needsGrantsWrite: false,
          required: false,
          secret: false,
          set: true,
          source: OPERATOR_FILE,
          value: 'eu',
        },
      ],
    });

    expect(settingOf('url')).toBe(
      `redis://redis.example.test:6379/0Credentials in this value are hidden${OPERATOR_FILE}`,
    );
    expect(settingOf('region')).toBe(`eu${OPERATOR_FILE}`);
  });

  it('shows the description of a setting in its row and not as a title', () => {
    show(DOCUMENT);

    expect(termOf('region').parentElement).toHaveTextContent('Region of the service.');
    expect(document.querySelector('[title]')).toBeNull();
    expect(termOf('retries').parentElement?.querySelectorAll('dd')).toHaveLength(1);
  });

  it('names the value of a setting with its key through a description list', () => {
    show(DOCUMENT);

    expect(termOf('region').parentElement?.tagName).toBe('DL');
    expect(termOf('region').nextElementSibling?.tagName).toBe('DD');
    expect(termOf('region')).toHaveClass('break-all');
  });

  it('names the variables that can set a secret setting', () => {
    show({
      ...DOCUMENT,
      fields: [
        {
          key: 'apiKey',
          kind: 'string',
          needsGrantsWrite: false,
          secret: true,
          required: true,
          set: false,
          envNames: ['GEOCODER_KEY'],
        },
        {
          key: 'token',
          kind: 'string',
          needsGrantsWrite: false,
          secret: true,
          required: false,
          set: true,
          source: 'env:GEO_TOKEN',
          envNames: ['GEO_TOKEN', 'GEOCODER_TOKEN'],
        },
        {
          key: 'region',
          kind: 'string',
          needsGrantsWrite: false,
          secret: false,
          required: false,
          set: false,
          envNames: ['GEOCODER_REGION'],
        },
      ],
    });

    expect(settingOf('apiKey')).toBe('Secret, not setSet through GEOCODER_KEYRequireddefault');
    expect(settingOf('token')).toBe('Secret, setSet through GEO_TOKEN or GEOCODER_TOKENenv:GEO_TOKEN');
    expect(settingOf('region')).toBe('Not setdefault');
  });

  it('puts the required settings with no value first and keeps the order of the others', () => {
    show({
      ...DOCUMENT,
      fields: [
        {
          key: 'region',
          kind: 'string',
          needsGrantsWrite: false,
          secret: false,
          required: false,
          set: true,
          value: 'eu',
        },
        { key: 'retries', kind: 'number', needsGrantsWrite: false, secret: false, required: true, set: true, value: 3 },
        { key: 'apiKey', kind: 'string', needsGrantsWrite: false, secret: true, required: true, set: false },
        { key: 'note', kind: 'string', needsGrantsWrite: false, secret: false, required: false, set: false },
        { key: 'zone', kind: 'string', needsGrantsWrite: false, secret: false, required: true, set: false },
      ],
    });

    expect([...document.querySelectorAll('dt')].map((term) => term.textContent)).toEqual([
      'apiKey',
      'zone',
      'region',
      'retries',
      'note',
    ]);
  });

  it('renders the node of the list slot in place of the rows, with the settings in the order of the schema', () => {
    state.query = { data: { status: 200, body: DOCUMENT }, isPending: false, isError: false };
    render(
      <DetailSettings
        pluginId="geocoder-a"
        settings={[]}
        ignored={[]}
        list={(fields) => <output>{fields.map((field) => field.key).join(' ')}</output>}
      />,
    );

    expect(screen.getByText('apiKey token region retries hosts note')).toBeInTheDocument();
    expect(document.querySelector('dt')).toBeNull();
    expect(screen.getByText('Not read by the plugin: legacyUrl')).toBeInTheDocument();
  });

  it('does not call the list slot for a plugin with no setting', () => {
    state.query = { data: { status: 200, body: { ...DOCUMENT, fields: [] } }, isPending: false, isError: false };
    const list = vi.fn();
    render(<DetailSettings pluginId="geocoder-a" settings={[]} ignored={[]} list={list} />);

    expect(screen.getByText('This plugin has no settings to show.')).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });

  it('renders no input and no save or edit control', () => {
    show(DOCUMENT);

    expect(screen.queryAllByRole('textbox')).toEqual([]);
    expect(screen.queryAllByRole('combobox')).toEqual([]);
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('names the settings that the plugin does not read', () => {
    show(DOCUMENT);

    expect(screen.getByText('Not read by the plugin: legacyUrl')).toBeInTheDocument();
  });

  it('says so when the plugin has no settings schema', () => {
    show({ pluginId: 'geocoder-b', enabled: false, hasSchema: false, fields: [], ignoredSettings: [] });

    expect(screen.getByText('This plugin has no settings.')).toBeInTheDocument();
  });

  it('lists each configured key with its source and no value when the plugin has no settings schema', () => {
    state.query = {
      data: { status: 200, body: { ...DOCUMENT, hasSchema: false, fields: [], ignoredSettings: [] } },
      isPending: false,
      isError: false,
    };
    render(
      <DetailSettings
        pluginId="geocoder-a"
        settings={[
          { key: 'apiKey', source: 'env:GEOCODER_KEY' },
          { key: 'region', source: OPERATOR_FILE },
        ]}
        ignored={['legacyUrl']}
      />,
    );

    expect(valueOf('apiKey')).toBe('env:GEOCODER_KEY');
    expect(valueOf('region')).toBe(OPERATOR_FILE);
    expect(valueOf('Not read by the plugin')).toBe('legacyUrl');
    expect(screen.queryByText('This plugin has no settings.')).toBeNull();
  });

  it('shows a placeholder while the settings load', () => {
    render(<DetailSettings pluginId="geocoder-a" settings={[]} ignored={[]} />);

    expect(screen.getByTestId('plugin-settings-loading')).toBeInTheDocument();
  });

  it.each([
    ['the query fails', { isPending: false, isError: true }],
    ['the hub refuses the caller', { data: { status: 403 }, isPending: false, isError: false }],
  ])('shows an alert and the sources of the status document when %s', (_name, query) => {
    state.query = query;

    render(
      <DetailSettings
        pluginId="geocoder-a"
        settings={[{ key: 'apiKey', source: 'env:GEOCODER_KEY' }]}
        ignored={['legacyUrl']}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Setting values are not available');
    expect(valueOf('apiKey')).toBe('env:GEOCODER_KEY');
    expect(valueOf('Not read by the plugin')).toBe('legacyUrl');
  });
});
