// the settings editor is one form for the plugin: a typed control per setting key, and one batch of pending edits.
// the management routes, the settings query and the toasts are stubs.
import {
  PLUGIN_LAYER_EDIT_BATCH_MAX,
  type PluginManagementState,
  type PluginSettingsDocument,
  type PluginSettingsField,
} from '@repo/api-client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@repo/api-client', async (original) => ({
  ...(await original<typeof import('@repo/api-client')>()),
  PLUGIN_LAYER_EDIT_BATCH_MAX: 8,
}));
vi.mock('~/lib/api', async () => ({ tsr: (await import('./management-fixture')).tsrStub }));

import { toast } from 'sonner';

import {
  EMPTY_TEXT,
  GUARDED_NOTE,
  INVALID_JSON_TEXT,
  READ_ONLY_NOTE,
  SettingsEditor,
  TOO_MANY_TEXT,
  TYPED_CREDENTIALS_TEXT,
} from '../settings-editor';
import { PluginManagementProvider } from '../use-plugin-management';
import { api, hold, MANAGEMENT, PENDING, resetApi, setManagement, setSettings } from './management-fixture';
import { OPERATOR_FILE } from './status-fixture';

const PACKAGE = '@acme/geocoder-a';
const REDACTED_URL = 'https://db.example/geo';

type FieldFacts = Pick<PluginSettingsField, 'secret' | 'required' | 'set' | 'needsGrantsWrite'>;
const PLAIN: FieldFacts = { secret: false, required: false, set: true, needsGrantsWrite: false };
const UNSET: FieldFacts = { secret: false, required: false, set: false, needsGrantsWrite: false };

const FIELDS: PluginSettingsField[] = [
  {
    ...PLAIN,
    key: 'region',
    kind: 'string',
    description: 'Region of the service.',
    source: OPERATOR_FILE,
    value: 'eu',
  },
  { ...PLAIN, key: 'mode', kind: 'enum', options: ['fast', 'exact'], value: 'fast' },
  { ...PLAIN, key: 'retries', kind: 'number', description: 'Attempts for each request.', value: 3 },
  { ...PLAIN, key: 'verbose', kind: 'boolean', description: 'Logs each request.', value: false },
  {
    ...PLAIN,
    key: 'hosts',
    kind: 'json',
    description: 'Hosts of the service.',
    source: OPERATOR_FILE,
    value: ['a', 'b'],
  },
  { ...UNSET, key: 'limits', kind: 'json' },
  {
    key: 'apiKey',
    kind: 'string',
    description: 'Key of the service.',
    secret: true,
    needsGrantsWrite: false,
    required: false,
    set: true,
    source: 'env:GEOCODER_KEY',
    envNames: ['GEOCODER_KEY', 'GEO_KEY'],
  },
  {
    ...PLAIN,
    key: 'databaseUrl',
    kind: 'string',
    source: OPERATOR_FILE,
    value: REDACTED_URL,
    credentialsRemoved: true,
  },
];

const UNSET_FIELDS: PluginSettingsField[] = [
  { ...PLAIN, key: 'region', kind: 'string', value: 'eu' },
  { ...UNSET, key: 'strict', kind: 'boolean' },
  { ...UNSET, key: 'cache', kind: 'boolean', default: true },
  { ...UNSET, key: 'endpoint', kind: 'string', required: true, default: 'https://geo.example' },
  { ...UNSET, key: 'timeout', kind: 'number', default: 30 },
  { ...UNSET, key: 'tier', kind: 'enum' },
  { ...UNSET, key: 'level', kind: 'enum', options: ['low', 'high'], required: true },
  { ...PLAIN, key: 'geo.zone', kind: 'string', value: 'a' },
];

function documentOf(fields: PluginSettingsField[]): PluginSettingsDocument {
  return { pluginId: 'geocoder-a', enabled: true, hasSchema: true, fields, ignoredSettings: [] };
}

function editor() {
  return (
    <PluginManagementProvider>
      <SettingsEditor pluginId="geocoder-a" packageName={PACKAGE} settings={[]} ignored={[]} />
    </PluginManagementProvider>
  );
}

function renderEditor(fields: PluginSettingsField[] = FIELDS) {
  setSettings(documentOf(fields));
  return render(editor());
}

function layerOf(settings: Record<string, unknown>): PluginManagementState {
  return { ...MANAGEMENT, layer: { ...MANAGEMENT.layer, plugins: [{ package: PACKAGE, settings }] } };
}

function pendingRegion(after?: string): PluginManagementState {
  return {
    ...layerOf({ region: 'asia' }),
    pending: {
      version: 2,
      baseRevision: 12,
      edits: [
        {
          kind: 'setting',
          package: PACKAGE,
          key: 'region',
          ...(after === undefined ? { remove: true } : { value: after }),
        },
      ],
      changes: [
        { area: 'setting', subject: PACKAGE, key: 'region', before: 'asia', ...(after === undefined ? {} : { after }) },
      ],
      authors: [],
    },
  };
}

function pendingNew(key: string, after: unknown): PluginManagementState {
  return {
    ...MANAGEMENT,
    pending: {
      version: 2,
      baseRevision: 12,
      edits: [{ kind: 'setting', package: PACKAGE, key, value: after }],
      changes: [{ area: 'setting', subject: PACKAGE, key, after }],
      authors: [],
    },
  };
}

function settingOf(key: string): HTMLElement {
  return screen.getByRole('group', { name: key });
}

function settingKeys(): (string | null)[] {
  return [...document.querySelectorAll('[role="group"][aria-label], dt')].map(
    (node) => node.getAttribute('aria-label') ?? node.textContent,
  );
}

function editorOf(key: string): HTMLElement {
  return screen.getByRole('textbox', { name: key });
}

function numberOf(key: string): HTMLElement {
  return screen.getByRole('spinbutton', { name: key });
}

function selectOf(key: string): HTMLElement {
  return screen.getByRole('combobox', { name: key });
}

function checkboxOf(key: string): HTMLElement {
  return within(settingOf(key)).getByRole('checkbox');
}

async function choose(key: string, option: string) {
  fireEvent.click(selectOf(key));
  fireEvent.keyDown(await screen.findByRole('option', { name: option }), { key: 'Enter' });
}

function type(key: string, value: string) {
  fireEvent.change(editorOf(key), { target: { value } });
}

function submit(): HTMLElement {
  return screen.getByRole('button', { name: 'Add to pending changes' });
}

function discard(): HTMLElement {
  return screen.getByRole('button', { name: 'Discard edits' });
}

function count(): HTMLElement {
  return screen.getByRole('status');
}

function resetOf(key: string): HTMLElement {
  return screen.getByRole('button', { name: `Reset ${key}` });
}

function queryReset(key: string): HTMLElement | null {
  return screen.queryByRole('button', { name: `Reset ${key}` });
}

function rowOf(key: string): HTMLElement | null {
  return screen.getByText(key, { selector: 'dt' }).parentElement;
}

function batch(values: Record<string, unknown>, version = MANAGEMENT.pendingVersion) {
  return {
    body: {
      edits: Object.entries(values).map(([key, value]) => ({ kind: 'setting', package: PACKAGE, key, value })),
      version,
    },
  };
}

beforeEach(() => {
  resetApi();
  api.put.mockResolvedValue({ status: 200, body: MANAGEMENT });
  api.putMany.mockResolvedValue({ status: 200, body: MANAGEMENT });
  vi.mocked(toast.error).mockReset();
});

describe('SettingsEditor', () => {
  it('prefills each control with the value of its kind', () => {
    renderEditor();

    expect(editorOf('region')).toHaveValue('eu');
    expect(selectOf('mode')).toHaveTextContent('fast');
    expect(numberOf('retries')).toHaveValue(3);
    expect(checkboxOf('verbose')).not.toBeChecked();
    expect(editorOf('hosts')).toHaveValue(JSON.stringify(['a', 'b'], null, 2));
    expect(editorOf('hosts')).toHaveAttribute('rows', '3');
    expect(editorOf('limits')).toHaveValue('');
  });

  it('holds every setting in one form', () => {
    renderEditor();

    expect(screen.getAllByRole('form')).toHaveLength(1);
    expect(screen.getByRole('form', { name: `Settings of ${PACKAGE}` })).toContainElement(editorOf('hosts'));
  });

  it('labels a control with the key one time and shows the description and the source', () => {
    renderEditor();

    expect(screen.getAllByText('region')).toHaveLength(1);
    expect(settingOf('region')).toHaveTextContent('Region of the service.');
    expect(settingOf('region')).toHaveTextContent(OPERATOR_FILE);
    expect(settingOf('mode')).toHaveTextContent('default');
    expect(settingOf('retries')).toHaveTextContent('Attempts for each request.');
    expect(settingOf('verbose')).toHaveTextContent('Logs each request.');
    expect(settingOf('verbose')).toHaveTextContent('default');
  });

  it('asks for JSON only on a setting of the json kind', () => {
    renderEditor();

    expect(settingOf('hosts')).toHaveTextContent('Hosts of the service. Enter the value as JSON.');
    expect(settingOf('limits')).toHaveTextContent('Enter the value as JSON.');
    expect(screen.getAllByText(/Enter the value as JSON\./)).toHaveLength(2);
  });

  it('offers the values of an enum setting in a select', async () => {
    renderEditor();

    fireEvent.click(selectOf('mode'));

    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual(['fast', 'exact']);
  });

  it('gives an enum setting with no listed value a text control', () => {
    renderEditor(UNSET_FIELDS);

    expect(editorOf('tier')).toHaveValue('');
  });

  it('gives a boolean setting with no value and no default a select that reads Not set', () => {
    renderEditor(UNSET_FIELDS);

    expect(selectOf('strict')).toHaveTextContent('Not set');
    expect(within(settingOf('strict')).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows the default of a boolean setting with no value in a checkbox', () => {
    renderEditor(UNSET_FIELDS);

    expect(checkboxOf('cache')).toBeChecked();
    expect(count()).toHaveTextContent('No change');
  });

  it('shows the default of a text and of a number setting with no value as the placeholder', () => {
    renderEditor(UNSET_FIELDS);

    expect(editorOf('endpoint')).toHaveAttribute('placeholder', 'https://geo.example');
    expect(editorOf('endpoint')).toHaveValue('');
    expect(numberOf('timeout')).toHaveAttribute('placeholder', '30');
    expect(editorOf('region')).not.toHaveAttribute('placeholder');
  });

  it('shows no placeholder for a setting with a default once it has a value', () => {
    setManagement(layerOf({ endpoint: 'https://other.example' }));

    renderEditor(UNSET_FIELDS);

    expect(editorOf('endpoint')).toHaveValue('https://other.example');
    expect(editorOf('endpoint')).not.toHaveAttribute('placeholder');
  });

  it('marks the required settings', () => {
    renderEditor(UNSET_FIELDS);

    expect(within(settingOf('endpoint')).getByText('Required')).toBeInTheDocument();
    expect(within(settingOf('level')).getByText('Required')).toBeInTheDocument();
    expect(screen.getAllByText('Required')).toHaveLength(2);
  });

  it('puts the required settings with no value first and keeps the order of the others', () => {
    renderEditor([
      ...UNSET_FIELDS,
      { key: 'apiKey', kind: 'string', needsGrantsWrite: false, secret: true, required: true, set: false },
      { ...PLAIN, key: 'owner', kind: 'string', required: true, value: 'ops' },
    ]);

    expect(settingKeys()).toEqual([
      'endpoint',
      'level',
      'apiKey',
      'region',
      'strict',
      'cache',
      'timeout',
      'tier',
      'geo.zone',
      'owner',
    ]);
  });

  it('shows the count and both form buttons disabled while nothing is changed, and no button per setting', () => {
    renderEditor();

    expect(count()).toHaveTextContent(/^No change$/);
    expect(submit()).toBeDisabled();
    expect(discard()).toBeDisabled();
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });

  it('counts the changed settings and counts a value that is typed back as not changed', () => {
    renderEditor();

    type('region', 'us');
    expect(count()).toHaveTextContent(/^1 changed setting$/);
    expect(submit()).toBeEnabled();
    expect(discard()).toBeEnabled();

    fireEvent.change(numberOf('retries'), { target: { value: '5' } });
    expect(count()).toHaveTextContent(/^2 changed settings$/);

    type('region', 'eu');
    fireEvent.change(numberOf('retries'), { target: { value: '3' } });
    expect(count()).toHaveTextContent(/^No change$/);
    expect(submit()).toBeDisabled();
  });

  it('sends every changed setting in one request, each with the value of its kind, in the order of the form', async () => {
    renderEditor();

    type('hosts', '["a", "c"]');
    fireEvent.click(checkboxOf('verbose'));
    fireEvent.change(numberOf('retries'), { target: { value: '5' } });
    await choose('mode', 'exact');
    type('region', '"us" east');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledTimes(1));
    expect(api.putMany).toHaveBeenCalledWith(
      batch({ region: '"us" east', mode: 'exact', retries: 5, verbose: true, hosts: ['a', 'c'] }),
    );
    expect(api.put).not.toHaveBeenCalled();
  });

  it('leaves no changed setting after the hub stored the batch', async () => {
    renderEditor();

    type('region', 'us');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(count()).toHaveTextContent('No change'));
    expect(editorOf('region')).toHaveValue('us');
    expect(submit()).toBeDisabled();
  });

  it('saves a boolean setting with no value as false', async () => {
    renderEditor(UNSET_FIELDS);

    await choose('strict', 'false');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ strict: false })));
  });

  it('saves a boolean setting with no value as true', async () => {
    renderEditor(UNSET_FIELDS);

    await choose('strict', 'true');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ strict: true })));
  });

  it('saves false over the default of a boolean setting', async () => {
    renderEditor(UNSET_FIELDS);

    fireEvent.click(checkboxOf('cache'));
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ cache: false })));
  });

  it('sends a key with a dot as it is and leaves the other settings alone', async () => {
    renderEditor(UNSET_FIELDS);

    type('geo.zone', 'b');
    expect(count()).toHaveTextContent('1 changed setting');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ 'geo.zone': 'b' })));
  });

  it('sends the version of the pending change set that it read', async () => {
    setManagement({ ...MANAGEMENT, pending: PENDING });

    renderEditor();
    type('hosts', '[]');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ hosts: [] }, PENDING.version)));
  });

  it('sends nothing when the form is submitted with no changed setting', async () => {
    renderEditor();

    fireEvent.submit(screen.getByRole('form'));

    await waitFor(() => expect(submit()).toBeDisabled());
    expect(api.putMany).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('puts the typed values back with Discard edits and sends nothing', () => {
    renderEditor();

    type('region', 'us');
    fireEvent.click(checkboxOf('verbose'));
    fireEvent.click(discard());

    expect(editorOf('region')).toHaveValue('eu');
    expect(checkboxOf('verbose')).not.toBeChecked();
    expect(count()).toHaveTextContent('No change');
    expect(api.putMany).not.toHaveBeenCalled();
  });

  it('sends nothing at all when one changed setting has an error', async () => {
    renderEditor();

    type('region', 'us');
    type('hosts', 'a, b');
    fireEvent.click(submit());

    expect(await within(settingOf('hosts')).findByText(INVALID_JSON_TEXT)).toBeInTheDocument();
    expect(api.putMany).not.toHaveBeenCalled();
    expect(editorOf('region')).toHaveValue('us');
    expect(count()).toHaveTextContent('2 changed settings');
  });

  it('shows the error of each changed setting that has one', async () => {
    renderEditor();

    type('region', '');
    fireEvent.change(numberOf('retries'), { target: { value: '' } });
    type('hosts', ' ');
    fireEvent.click(submit());

    expect(await within(settingOf('region')).findByText(EMPTY_TEXT)).toBeInTheDocument();
    expect(within(settingOf('retries')).getByText(EMPTY_TEXT)).toBeInTheDocument();
    expect(within(settingOf('hosts')).getByText(EMPTY_TEXT)).toBeInTheDocument();
    expect(api.putMany).not.toHaveBeenCalled();
  });

  it('sends the batch after the error is corrected', async () => {
    renderEditor();

    type('hosts', 'a, b');
    fireEvent.click(submit());
    expect(await screen.findByText(INVALID_JSON_TEXT)).toBeInTheDocument();
    type('hosts', '["c"]');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ hosts: ['c'] })));
  });

  it.each([
    ['a text value', 'region', 'postgres://geo:hunter2@db.example/geo'],
    ['a user name without a password', 'region', 'https://geo@db.example/geo'],
    ['a value inside a list', 'hosts', '["a", "https://geo:hunter2@db.example"]'],
    ['a value inside an object', 'hosts', '{ "primary": { "url": "https://geo:hunter2@db.example" } }'],
    ['a token in the query', 'region', 'https://db.example/geo?api_key=abc'],
  ])('refuses a URL with credentials as %s on its setting and sends nothing', async (_name, key, text) => {
    renderEditor();

    fireEvent.change(numberOf('retries'), { target: { value: '5' } });
    type(key, text);
    fireEvent.click(submit());

    expect(await within(settingOf(key)).findByText(TYPED_CREDENTIALS_TEXT)).toBeInTheDocument();
    expect(api.putMany).not.toHaveBeenCalled();
    expect(editorOf(key)).toHaveValue(text);
  });

  it('sends a URL without credentials', async () => {
    renderEditor();

    type('region', 'https://db.example/geo');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ region: 'https://db.example/geo' })));
  });

  it('sends nothing and says so when more settings are changed than one step takes', async () => {
    const keys = Array.from({ length: PLUGIN_LAYER_EDIT_BATCH_MAX + 1 }, (_value, index) => `key${index}`);
    renderEditor(keys.map((key) => ({ ...PLAIN, key, kind: 'string', value: 'a' })));

    for (const key of keys) type(key, 'b');
    fireEvent.click(submit());

    expect(await screen.findByText(TOO_MANY_TEXT)).toBeInTheDocument();
    expect(api.putMany).not.toHaveBeenCalled();
  });

  it('keeps a refused batch unsaved so that the same values can be sent again', async () => {
    api.putMany.mockRejectedValueOnce({ status: 409, body: { message: 'stale version' } });

    renderEditor();
    type('region', 'us');
    fireEvent.click(submit());

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(editorOf('region')).toHaveValue('us');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(count()).toHaveTextContent('No change'));
  });

  it('shows the message of the hub when it refuses the batch', async () => {
    const message = 'The environment variable HYDRAOS_PLUGIN_GEOCODER_A_SETTINGS sets this value.';
    api.putMany.mockRejectedValue({ status: 400, body: { message } });

    renderEditor();
    type('region', 'us');
    fireEvent.click(submit());

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
  });

  it('the text of the credentials check agrees with the message of the hub', () => {
    expect(TYPED_CREDENTIALS_TEXT).toContain('a URL with a user, a password or a credential in the query');
    expect(TYPED_CREDENTIALS_TEXT).toContain('Put the secret in the environment variable of a secret setting');
  });

  it('sends a URL with a query that holds no credential', async () => {
    renderEditor();

    type('region', 'https://db.example/geo?zone=eu');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ region: 'https://db.example/geo?zone=eu' })));
  });

  it('shows the message of the hub on the control of the setting that it names', async () => {
    const message = 'Setting region of @acme/geocoder-a holds a URL with a credential in the query.';
    api.putMany.mockRejectedValue({ status: 400, body: { message } });

    renderEditor();
    type('region', 'us');
    type('hosts', '["c"]');
    fireEvent.click(submit());

    expect(await within(settingOf('region')).findByText(message)).toBeInTheDocument();
    expect(within(settingOf('hosts')).queryByText(message)).not.toBeInTheDocument();
  });

  it('shows the message of the hub only on the key that it names when one key starts with another', async () => {
    const message = 'Setting hosts of @acme/geocoder-a holds a URL with a credential in the query.';
    api.putMany.mockRejectedValue({ status: 400, body: { message } });

    renderEditor([
      { ...PLAIN, key: 'host', kind: 'string', value: 'a' },
      { ...PLAIN, key: 'hosts', kind: 'string', value: 'b' },
    ]);
    type('host', 'c');
    type('hosts', 'd');
    fireEvent.click(submit());

    expect(await within(settingOf('hosts')).findByText(message)).toBeInTheDocument();
    expect(within(settingOf('host')).queryByText(message)).not.toBeInTheDocument();
  });

  it('shows the message of the hub above the buttons when it names no setting', async () => {
    const message = 'The plugin config is locked.';
    api.putMany.mockRejectedValue({ status: 400, body: { message } });

    renderEditor();
    type('region', 'us');
    fireEvent.click(submit());

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(within(settingOf('region')).queryByText(message)).not.toBeInTheDocument();
  });

  it('disables every control while a write runs and until the state is read again', async () => {
    setManagement(layerOf({ region: 'us' }));
    const stored = hold(api.putMany, { status: 200, body: MANAGEMENT });
    const read = hold(api.invalidate);

    renderEditor();
    type('hosts', '[]');
    fireEvent.click(submit());

    await waitFor(() => expect(editorOf('region')).toBeDisabled());
    expect(editorOf('hosts')).toBeDisabled();
    expect(selectOf('mode')).toBeDisabled();
    expect(numberOf('retries')).toBeDisabled();
    expect(checkboxOf('verbose')).toHaveAttribute('aria-disabled', 'true');
    expect(submit()).toBeDisabled();
    expect(resetOf('region')).toBeDisabled();

    stored();
    await waitFor(() => expect(api.invalidate).toHaveBeenCalled());
    expect(editorOf('region')).toBeDisabled();

    read();
    await waitFor(() => expect(editorOf('region')).toBeEnabled());
    expect(resetOf('region')).toBeEnabled();
  });

  it('renders a locked key disabled with the variable name and leaves the others editable', () => {
    setManagement({
      ...layerOf({ region: 'us', hosts: [] }),
      locks: [{ area: 'setting', subject: PACKAGE, key: 'region', source: 'HYDRAOS_PLUGIN_GEOCODER_A_SETTINGS' }],
    });

    renderEditor();

    expect(editorOf('region')).toBeDisabled();
    expect(resetOf('region')).toBeDisabled();
    expect(settingOf('region')).toHaveTextContent('Set by HYDRAOS_PLUGIN_GEOCODER_A_SETTINGS');
    expect(editorOf('hosts')).toBeEnabled();
    expect(resetOf('hosts')).toBeEnabled();
  });

  it('offers the reset action only for a key of the database layer or of the pending changes', () => {
    setManagement({ ...pendingNew('region', 'us'), layer: layerOf({ retries: 4 }).layer });

    renderEditor();

    expect(resetOf('region')).toBeEnabled();
    expect(resetOf('region')).toHaveTextContent(/^Reset$/);
    expect(resetOf('region')).toHaveAttribute(
      'title',
      'Removes the value that this page set. The value of a lower source then applies.',
    );
    expect(resetOf('retries')).toBeEnabled();
    expect(queryReset('hosts')).not.toBeInTheDocument();
    expect(queryReset('verbose')).not.toBeInTheDocument();
  });

  it('resets a key of the database layer at once with a remove edit', async () => {
    setManagement(layerOf({ region: 'us' }));

    renderEditor();
    fireEvent.click(resetOf('region'));

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith({
        body: {
          edit: { kind: 'setting', package: PACKAGE, key: 'region', remove: true },
          version: MANAGEMENT.pendingVersion,
        },
      }),
    );
    expect(api.putMany).not.toHaveBeenCalled();
  });

  it('Reset makes a setting with an unsaved edit show the value that the removal leaves', async () => {
    setManagement(layerOf({ region: 'us' }));
    api.put.mockImplementation(() => {
      setManagement(pendingRegion());
      return Promise.resolve({ status: 200, body: pendingRegion() });
    });
    renderEditor();
    type('region', 'mine');

    fireEvent.click(resetOf('region'));

    await waitFor(() => expect(editorOf('region')).toHaveValue('eu'));
    expect(settingOf('region')).toHaveTextContent('Pending removal');
    expect(count()).toHaveTextContent('No change');
    expect(submit()).toBeDisabled();
  });

  it('Reset of a setting with an unsaved edit and no value left empties its control', async () => {
    setManagement(pendingNew('limits', { rate: 5 }));
    api.put.mockImplementation(() => {
      setManagement(MANAGEMENT);
      return Promise.resolve({ status: 200, body: MANAGEMENT });
    });
    renderEditor();
    type('limits', '{"rate": 9}');

    fireEvent.click(resetOf('limits'));

    await waitFor(() => expect(editorOf('limits')).toHaveValue(''));
    expect(count()).toHaveTextContent('No change');
  });

  it('Reset of one setting keeps the unsaved edit of another setting', async () => {
    setManagement(layerOf({ region: 'us' }));
    api.put.mockImplementation(() => {
      setManagement(pendingRegion());
      return Promise.resolve({ status: 200, body: pendingRegion() });
    });
    renderEditor();
    type('hosts', '["c"]');

    fireEvent.click(resetOf('region'));

    await waitFor(() => expect(editorOf('region')).toHaveValue('eu'));
    expect(editorOf('hosts')).toHaveValue('["c"]');
    expect(count()).toHaveTextContent('1 changed setting');
  });

  it('keeps the unsaved edit of a setting when the hub refuses its Reset', async () => {
    setManagement(layerOf({ region: 'us' }));
    api.put.mockRejectedValue({ status: 409, body: { message: 'stale' } });
    renderEditor();
    type('region', 'mine');

    fireEvent.click(resetOf('region'));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(editorOf('region')).toHaveValue('mine');
    expect(count()).toHaveTextContent('1 changed setting');
  });

  it('does not move an unsaved value to another key when the field list changes', () => {
    const region: PluginSettingsField = { ...PLAIN, key: 'region', kind: 'string', value: 'eu' };
    const zone: PluginSettingsField = { ...PLAIN, key: 'zone', kind: 'string', value: 'a' };
    const tier: PluginSettingsField = { ...PLAIN, key: 'tier', kind: 'string', value: 'gold' };
    const { rerender } = renderEditor([region, zone]);
    type('region', 'mine');

    setSettings(documentOf([tier, region, zone]));
    rerender(editor());

    expect(editorOf('tier')).toHaveValue('gold');
    expect(editorOf('region')).toHaveValue('eu');
    expect(editorOf('zone')).toHaveValue('a');
    expect(count()).toHaveTextContent('No change');
  });

  it('keeps an unsaved value when the settings are read again with the same field list', () => {
    const { rerender } = renderEditor();
    type('region', 'mine');

    setSettings(documentOf(FIELDS.map((field) => ({ ...field }))));
    rerender(editor());

    expect(editorOf('region')).toHaveValue('mine');
    expect(count()).toHaveTextContent('1 changed setting');
  });

  it('marks a key with a pending change', () => {
    setManagement(pendingNew('region', 'us'));

    renderEditor();

    expect(settingOf('region')).toHaveTextContent('Pending change');
    expect(settingOf('hosts')).not.toHaveTextContent('Pending change');
  });

  it('shows the pending value of a key and the value that the hub runs under it', () => {
    setManagement(pendingRegion('us'));

    renderEditor();

    expect(editorOf('region')).toHaveValue('us');
    expect(within(settingOf('region')).getByText('The hub runs: eu')).toBeInTheDocument();
    expect(count()).toHaveTextContent('No change');
  });

  it('says that the hub runs no value under a pending value of a setting with none', () => {
    setManagement(pendingNew('limits', { rate: 5 }));

    renderEditor();

    expect(within(settingOf('limits')).getByText('The hub runs: no value')).toBeInTheDocument();
  });

  it('shows the running value of a key with a pending removal and no line about the hub', () => {
    setManagement(pendingRegion());

    renderEditor();

    expect(editorOf('region')).toHaveValue('eu');
    expect(settingOf('region')).toHaveTextContent('Pending removal');
    expect(screen.queryByText(/The hub runs/)).not.toBeInTheDocument();
  });

  it('shows no value under a pending removal of a value that the database layer supplies, and the running value under it', () => {
    setManagement(pendingRegion());

    renderEditor([{ ...PLAIN, key: 'region', kind: 'string', source: 'database', value: 'asia', default: 'eu' }]);

    expect(editorOf('region')).toHaveValue('');
    expect(editorOf('region')).toHaveAttribute('placeholder', 'eu');
    expect(settingOf('region')).toHaveTextContent('Pending removal');
    expect(within(settingOf('region')).getByText('The hub runs: asia')).toBeInTheDocument();
  });

  it('shows the value of the applied layer that the hub does not run yet, with the running value under it', () => {
    setManagement(layerOf({ region: 'asia', hosts: ['a', 'b'], retries: 7, verbose: true }));

    renderEditor();

    expect(editorOf('region')).toHaveValue('asia');
    expect(numberOf('retries')).toHaveValue(7);
    expect(checkboxOf('verbose')).toBeChecked();
    expect(settingOf('region')).toHaveTextContent('Waits for restart');
    expect(within(settingOf('region')).getByText('The hub runs: eu')).toBeInTheDocument();
    expect(within(settingOf('retries')).getByText('The hub runs: 3')).toBeInTheDocument();
    expect(within(settingOf('verbose')).getByText('The hub runs: false')).toBeInTheDocument();
    expect(settingOf('hosts')).not.toHaveTextContent('Waits for restart');
    expect(settingOf('hosts')).not.toHaveTextContent('The hub runs');
  });

  it('shows no line about the hub for a value that the hub runs', () => {
    renderEditor();

    expect(screen.queryByText(/The hub runs/)).not.toBeInTheDocument();
  });

  it('reads a setting named after an Object.prototype member as not set by the layer', () => {
    setManagement(layerOf({}));

    renderEditor([{ ...PLAIN, key: 'toString', kind: 'string', value: 'eu' }]);

    expect(editorOf('toString')).toHaveValue('eu');
    expect(queryReset('toString')).not.toBeInTheDocument();
    expect(settingOf('toString')).not.toHaveTextContent('The hub runs');
  });

  it('follows the hub when the pending changes are discarded', () => {
    setManagement(pendingRegion('us'));
    const { rerender } = renderEditor();
    expect(editorOf('region')).toHaveValue('us');

    setManagement({ ...MANAGEMENT, layer: pendingRegion().layer });
    rerender(editor());

    expect(editorOf('region')).toHaveValue('asia');
    expect(count()).toHaveTextContent('No change');
  });

  it('keeps a text that is not saved when the hub changes the value of the key, and follows the hub on the others', () => {
    const { rerender } = renderEditor();
    type('region', 'mine');

    setManagement({ ...pendingRegion('us'), layer: layerOf({ region: 'asia', retries: 9 }).layer });
    rerender(editor());

    expect(editorOf('region')).toHaveValue('mine');
    expect(numberOf('retries')).toHaveValue(9);
    expect(count()).toHaveTextContent('1 changed setting');
  });

  it('a secret key keeps a read-only row with the description and the variable names, and sends nothing', () => {
    setManagement(layerOf({ apiKey: 'old' }));

    renderEditor();

    expect(rowOf('apiKey')).toHaveTextContent('Secret, set');
    expect(rowOf('apiKey')).toHaveTextContent('Set through GEOCODER_KEY or GEO_KEY');
    expect(rowOf('apiKey')).toHaveTextContent('env:GEOCODER_KEY');
    expect(rowOf('apiKey')).toHaveTextContent('Key of the service.');
    expect(screen.queryByRole('textbox', { name: 'apiKey' })).not.toBeInTheDocument();
    expect(queryReset('apiKey')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('old');
  });

  it('a value without its credentials keeps a read-only row and never fills a control', () => {
    setManagement(layerOf({ databaseUrl: 'postgres://geo:hunter2@db.example/geo' }));

    renderEditor();

    expect(rowOf('databaseUrl')).toHaveTextContent(REDACTED_URL);
    expect(screen.queryByRole('textbox', { name: 'databaseUrl' })).not.toBeInTheDocument();
    expect(queryReset('databaseUrl')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(REDACTED_URL)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('hunter2');
  });

  it('never sends a read-only setting with the batch', async () => {
    renderEditor();

    type('region', 'us');
    fireEvent.click(submit());

    await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ region: 'us' })));
  });

  it('explains the secret and credentials settings in one note above the list', () => {
    renderEditor();

    const notes = screen.getAllByText('Secret settings and values with credentials are read-only on this page.');
    expect(notes).toHaveLength(1);
    expect(notes[0].compareDocumentPosition(settingOf('region')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/is not editable on this page/)).not.toBeInTheDocument();
  });

  it('shows no note when every setting is editable', () => {
    renderEditor(FIELDS.filter((field) => !field.secret && !field.credentialsRemoved));

    expect(editorOf('region')).toBeInTheDocument();
    expect(screen.queryByText(READ_ONLY_NOTE)).not.toBeInTheDocument();
  });

  describe('a setting of a plugin with a secret, which needs the grants permission', () => {
    const ENDPOINT: PluginSettingsField = {
      ...PLAIN,
      key: 'endpoint',
      kind: 'string',
      needsGrantsWrite: true,
      source: OPERATOR_FILE,
      value: 'https://geo.example',
    };

    it('is read-only without the grants permission and says why', () => {
      setManagement({ ...MANAGEMENT, canWriteGrants: false });

      renderEditor([...FIELDS, ENDPOINT]);

      expect(rowOf('endpoint')).toHaveTextContent('https://geo.example');
      expect(screen.queryByRole('textbox', { name: 'endpoint' })).not.toBeInTheDocument();
      expect(queryReset('endpoint')).not.toBeInTheDocument();
      expect(editorOf('region')).toBeInTheDocument();
      expect(screen.getAllByText(GUARDED_NOTE)).toHaveLength(1);
    });

    it('is never sent with the batch without the grants permission', async () => {
      setManagement({ ...MANAGEMENT, canWriteGrants: false });
      renderEditor([...FIELDS, ENDPOINT]);

      type('region', 'us');
      fireEvent.click(submit());

      await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ region: 'us' })));
    });

    it('is editable with the grants permission and shows no note', async () => {
      renderEditor([...FIELDS, ENDPOINT]);

      type('endpoint', 'https://other.example');
      fireEvent.click(submit());

      await waitFor(() => expect(api.putMany).toHaveBeenCalledWith(batch({ endpoint: 'https://other.example' })));
      expect(screen.queryByText(GUARDED_NOTE)).not.toBeInTheDocument();
    });

    it('shows no form buttons when it is the only setting and the grants permission is missing', () => {
      setManagement({ ...MANAGEMENT, canWriteGrants: false });

      renderEditor([ENDPOINT]);

      expect(screen.getByText(GUARDED_NOTE)).toBeInTheDocument();
      expect(screen.queryByText(READ_ONLY_NOTE)).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
  });

  it('shows no form buttons when no setting is editable', () => {
    renderEditor(FIELDS.filter((field) => field.secret));

    expect(screen.getByText(READ_ONLY_NOTE)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows the read-only settings without the config write permission', () => {
    setManagement({ ...MANAGEMENT, canWriteConfig: false });

    renderEditor();

    expect(rowOf('region')).toHaveTextContent(`eu${OPERATOR_FILE}`);
    expect(rowOf('region')).toHaveTextContent('Region of the service.');
    expect(screen.queryByText(READ_ONLY_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
