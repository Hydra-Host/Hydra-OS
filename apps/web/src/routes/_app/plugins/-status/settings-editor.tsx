import {
  PLUGIN_LAYER_EDIT_BATCH_MAX,
  type PluginLayerChange,
  type PluginLayerEdit,
  type PluginSettingsField,
} from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { FormCheckbox } from '@repo/ui/form/form-checkbox';
import { FormInput } from '@repo/ui/form/form-input';
import { FormNumberInput } from '@repo/ui/form/form-number-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { FormTextarea } from '@repo/ui/form/form-textarea';
import { isRecord } from '@repo/utils';
import type { ComponentProps } from 'react';
import { type Control, useForm } from 'react-hook-form';

import { byNeedsValue, DetailSettings, SettingBadges, SettingRow, valueText } from './detail-settings';
import { EditMarks, pendingMark } from './edit-marks';
import { type PluginManagement, usePluginManagement } from './use-plugin-management';

interface SettingValues {
  text: string;
  amount: number | undefined;
  flag: boolean;
}

// a setting key with a dot would nest as a field path, so the position in the settings schema names the field
interface EditorValues {
  settings: SettingValues[];
}

type ControlKind = 'input' | 'number' | 'json' | 'select' | 'checkbox';

interface SettingView {
  field: PluginSettingsField;
  index: number;
  readOnly: boolean;
  guarded: boolean;
  control: ControlKind;
  pending: PluginLayerChange | undefined;
  inLayer: boolean;
  applied: unknown;
  shown: unknown;
  lock: string | undefined;
}

export const READ_ONLY_NOTE = 'Secret settings and values with credentials are read-only on this page.';
export const GUARDED_NOTE =
  'A change of a setting of a plugin with a secret needs the plugin-grants:write permission. These settings are read-only for you.';

export const EMPTY_TEXT = 'Enter a value, or use Reset.';
export const INVALID_JSON_TEXT = 'This is not valid JSON.';
export const JSON_HINT = 'Enter the value as JSON.';
export const TOO_MANY_TEXT = `One step takes at most ${PLUGIN_LAYER_EDIT_BATCH_MAX} settings. Discard some edits, then add the others.`;

// a key is case-sensitive, and the form labels are uppercase by default
const KEY_LABEL =
  '[&_label]:font-mono [&_label]:tracking-normal [&_label]:normal-case [&_label]:break-all [&_label]:text-text-primary';

const RESET_TITLE = 'Removes the value that this page set. The value of a lower source then applies.';

const BOOLEAN_OPTIONS = [
  { label: 'true', value: 'true' },
  { label: 'false', value: 'false' },
];

// an edit of such a key would store a secret as plain text in the pending set and the revisions
function isReadOnly(field: PluginSettingsField): boolean {
  return field.secret || field.credentialsRemoved === true;
}

export const TYPED_CREDENTIALS_TEXT =
  'This value holds a URL with a user, a password or a credential in the query, and the plugin manager does not store one. Put the secret in the environment variable of a secret setting.';

const CREDENTIAL_QUERY_KEY =
  /^(key|sig|auth|authorization)$|token|secret|passw|pwd|api[-_]?key|access[-_]?key|credential|signature/i;

// same rule as withoutUrlCredentials in packages/plugins-config/src/settings-document.ts, which web cannot import
function isUrlWithCredentials(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (
    url.username !== '' ||
    url.password !== '' ||
    [...url.searchParams.keys()].some((name) => CREDENTIAL_QUERY_KEY.test(name))
  );
}

// the hub stores a typed value as plain text in the pending set and the revisions
function holdsUrlCredentials(value: unknown): boolean {
  if (typeof value === 'string') return isUrlWithCredentials(value);
  if (Array.isArray(value)) return value.some(holdsUrlCredentials);
  return isRecord(value) && Object.values(value).some(holdsUrlCredentials);
}

function jsonText(value: unknown): string {
  return value === undefined ? '' : JSON.stringify(value, null, 2);
}

function controlKind(field: PluginSettingsField, shown: unknown): ControlKind {
  if (field.kind === 'json' || field.kind === 'number') return field.kind;
  if (field.kind === 'enum') return field.options === undefined ? 'input' : 'select';
  if (field.kind === 'string') return 'input';
  // a checkbox cannot show "no value", so a boolean with none takes a select, where false can be chosen
  return typeof shown === 'boolean' || typeof field.default === 'boolean' ? 'checkbox' : 'select';
}

const DATABASE_SOURCE = 'database';

const VALUE_NAMES = ['text', 'amount', 'flag'] as const;

function valueName(control: ControlKind): keyof SettingValues {
  if (control === 'checkbox') return 'flag';
  return control === 'number' ? 'amount' : 'text';
}

function settingValues(field: PluginSettingsField, shown: unknown): SettingValues {
  return {
    text: field.kind === 'json' ? jsonText(shown) : typeof shown === 'string' ? shown : '',
    amount: typeof shown === 'number' ? shown : undefined,
    flag: typeof shown === 'boolean' ? shown : field.default === true,
  };
}

type Typed = { value: unknown } | { name: 'text' | 'amount'; message: string };

function typedValue({ control, field }: SettingView, { text, amount, flag }: SettingValues): Typed {
  if (control === 'checkbox') return { value: flag };
  if (control === 'number') {
    return amount === undefined || Number.isNaN(amount) ? { name: 'amount', message: EMPTY_TEXT } : { value: amount };
  }
  if (text.trim() === '') return { name: 'text', message: EMPTY_TEXT };
  if (control === 'select' && field.kind === 'boolean') return { value: text === 'true' };
  if (control !== 'json') return { value: text };
  try {
    const value: unknown = JSON.parse(text);
    return { value };
  } catch {
    return { name: 'text', message: INVALID_JSON_TEXT };
  }
}

// the running value comes from a lower source unless the database layer supplies it, and the removal takes that layer away
function afterRemoval(field: PluginSettingsField): unknown {
  return field.source === DATABASE_SOURCE ? undefined : field.value;
}

function settingView(
  field: PluginSettingsField,
  index: number,
  packageName: string,
  management: PluginManagement,
): SettingView {
  const { key } = field;
  const pending = management.pendingFor(packageName).find((change) => change.area === 'setting' && change.key === key);
  const layer = management.state?.layer.plugins.find((entry) => entry.package === packageName)?.settings ?? {};
  const inLayer = Object.prototype.hasOwnProperty.call(layer, key);
  const applied = inLayer ? layer[key] : field.value;
  const removal = pending !== undefined && pending.after === undefined;
  const guarded = field.needsGrantsWrite && management.state?.canWriteGrants !== true;
  const readOnly = isReadOnly(field) || guarded;
  const shown = readOnly ? undefined : pending === undefined ? applied : removal ? afterRemoval(field) : pending.after;
  return {
    field,
    index,
    readOnly,
    guarded: guarded && !isReadOnly(field),
    control: controlKind(field, shown),
    pending,
    inLayer,
    applied,
    shown,
    lock: management.isLocked('setting', packageName, key),
  };
}

function defaultPlaceholder({ field, shown }: SettingView): string | undefined {
  if (shown !== undefined) return undefined;
  if (typeof field.default === 'string') return field.default;
  return typeof field.default === 'number' ? String(field.default) : undefined;
}

function SettingControl({
  view,
  control,
  management,
  onReset,
}: {
  view: SettingView;
  control: Control<EditorValues>;
  management: PluginManagement;
  onReset: (view: SettingView) => void;
}) {
  const { field, index, pending, inLayer, applied, shown, lock } = view;
  const { key } = field;
  const disabled = lock !== undefined || management.busy;
  const placeholder = defaultPlaceholder(view);
  const hubDiffers = jsonText(shown) !== jsonText(field.value);

  const marks = (
    <span className="flex flex-wrap items-center justify-end gap-2">
      <SettingBadges field={field} />
      <EditMarks
        pending={pendingMark(pending)}
        waitsForRestart={pending === undefined && inLayer && jsonText(applied) !== jsonText(field.value)}
        lock={lock}
      />
    </span>
  );

  return (
    <div role="group" aria-label={key} className="border-border-dim space-y-2 border-b py-3">
      {view.control === 'checkbox' && (
        <div className="flex max-w-xl items-start justify-between gap-2">
          <FormCheckbox
            control={control}
            name={`settings.${index}.flag`}
            label={key}
            description={field.description}
            disabled={disabled}
            className={KEY_LABEL}
          />
          {marks}
        </div>
      )}
      {view.control === 'number' && (
        <FormNumberInput
          control={control}
          name={`settings.${index}.amount`}
          label={key}
          labelRight={marks}
          description={field.description}
          placeholder={placeholder}
          disabled={disabled}
          className={`max-w-xl ${KEY_LABEL}`}
        />
      )}
      {view.control === 'json' && (
        <FormTextarea
          control={control}
          name={`settings.${index}.text`}
          label={key}
          labelRight={marks}
          description={[field.description, JSON_HINT].filter(Boolean).join(' ')}
          rows={3}
          disabled={disabled}
          className={`[&_textarea]:font-mono ${KEY_LABEL}`}
        />
      )}
      {view.control === 'select' && (
        <FormSelect
          control={control}
          name={`settings.${index}.text`}
          label={key}
          labelRight={marks}
          description={field.description}
          options={field.options?.map((option) => ({ label: option, value: option })) ?? BOOLEAN_OPTIONS}
          placeholder={placeholder ?? 'Not set'}
          disabled={disabled}
          className={`max-w-xl ${KEY_LABEL}`}
        />
      )}
      {view.control === 'input' && (
        <FormInput
          control={control}
          name={`settings.${index}.text`}
          label={key}
          labelRight={marks}
          description={field.description}
          placeholder={placeholder}
          disabled={disabled}
          className={`max-w-xl ${KEY_LABEL}`}
        />
      )}
      {hubDiffers && (
        <p className="text-text-muted text-xs break-all">
          {field.value === undefined ? 'The hub runs: no value' : `The hub runs: ${valueText(field.value)}`}
        </p>
      )}
      {(inLayer || pending !== undefined) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Reset ${key}`}
          title={RESET_TITLE}
          disabled={disabled}
          onClick={() => onReset(view)}
        >
          Reset
        </Button>
      )}
    </div>
  );
}

function changeCount(count: number): string {
  if (count === 0) return 'No change';
  return count === 1 ? '1 changed setting' : `${count} changed settings`;
}

function SettingsForm({
  fields,
  packageName,
  management,
}: {
  fields: PluginSettingsField[];
  packageName: string;
  management: PluginManagement;
}) {
  const inSchemaOrder = fields.map((field, index) => settingView(field, index, packageName, management));
  const views = [...inSchemaOrder].sort((a, b) => byNeedsValue(a.field, b.field));
  const shownValues: EditorValues = { settings: inSchemaOrder.map((view) => settingValues(view.field, view.shown)) };
  const {
    control,
    handleSubmit,
    setError,
    reset,
    resetField,
    formState: { dirtyFields, errors },
  } = useForm<EditorValues>({
    // the controls follow the hub after a discard, an apply or a remount, and a value that is not saved yet stays
    values: shownValues,
    resetOptions: { keepDirtyValues: true },
  });

  const editable = views.filter((view) => !view.readOnly);
  // reset takes the reset options of the form too, which would keep the values that it must replace
  const replaceAll = (values: EditorValues) => reset(values, { keepDirtyValues: false });

  const resetSetting = async (view: SettingView) => {
    const stored = await management.edit({ kind: 'setting', package: packageName, key: view.field.key, remove: true });
    if (!stored) return;
    // an unsaved edit would hide the value that the removal leaves: a field that is not dirty follows the hub
    for (const name of VALUE_NAMES) resetField(`settings.${view.index}.${name}`);
  };

  const dirty = editable.filter(
    (view) => view.lock === undefined && dirtyFields.settings?.[view.index]?.[valueName(view.control)] === true,
  );

  const save = handleSubmit(async (values) => {
    const edits: PluginLayerEdit[] = [];
    let refused = false;
    for (const view of dirty) {
      const entered = values.settings[view.index];
      if (entered === undefined) continue;
      const typed = typedValue(view, entered);
      if ('message' in typed) {
        setError(`settings.${view.index}.${typed.name}`, { message: typed.message });
        refused = true;
      } else if (holdsUrlCredentials(typed.value)) {
        setError(`settings.${view.index}.text`, { message: TYPED_CREDENTIALS_TEXT });
        refused = true;
      } else {
        edits.push({ kind: 'setting', package: packageName, key: view.field.key, value: typed.value });
      }
    }
    if (refused || edits.length === 0) return;
    if (edits.length > PLUGIN_LAYER_EDIT_BATCH_MAX) {
      setError('root.batch', { message: TOO_MANY_TEXT });
      return;
    }
    // a refused batch stays dirty, so the same values can be sent again
    const showRefusal = (message: string) => {
      const named = dirty.filter((view) => message.startsWith(`Setting ${view.field.key} of ${packageName} `));
      if (named.length === 0) setError('root.batch', { message });
      for (const view of named) setError(`settings.${view.index}.${valueName(view.control)}`, { message });
    };
    if (await management.editMany(edits, showRefusal)) replaceAll(values);
  });

  return (
    <form onSubmit={save} aria-label={`Settings of ${packageName}`}>
      {views.some((view) => view.readOnly && !view.guarded) && (
        <p className="text-text-muted py-1.5 text-sm">{READ_ONLY_NOTE}</p>
      )}
      {views.some((view) => view.guarded) && <p className="text-text-muted py-1.5 text-sm">{GUARDED_NOTE}</p>}
      {views.map((view) =>
        view.readOnly ? (
          <SettingRow key={view.field.key} field={view.field} />
        ) : (
          <SettingControl
            key={view.field.key}
            view={view}
            control={control}
            management={management}
            onReset={(target) => void resetSetting(target)}
          />
        ),
      )}
      {editable.length > 0 && (
        <div className="space-y-2 pt-3">
          {errors.root?.batch?.message !== undefined && (
            <p role="alert" className="text-status-offline text-sm">
              {errors.root.batch.message}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <FormSubmitButton control={control} size="sm" disabled={dirty.length === 0 || management.busy}>
              Add to pending changes
            </FormSubmitButton>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={dirty.length === 0}
              onClick={() => replaceAll(shownValues)}
            >
              Discard edits
            </Button>
            <span role="status" className="text-text-muted text-sm">
              {changeCount(dirty.length)}
            </span>
          </div>
        </div>
      )}
    </form>
  );
}

/** The settings of one plugin in one form, with a typed control per key that holds no secret. Read-only without the write permission. */
export function SettingsEditor({
  pluginId,
  packageName,
  settings,
  ignored,
}: Omit<ComponentProps<typeof DetailSettings>, 'list'> & { packageName: string }) {
  const management = usePluginManagement();

  return (
    <DetailSettings
      pluginId={pluginId}
      settings={settings}
      ignored={ignored}
      list={
        management.editable
          ? (fields) => (
              // the form holds its values by position, so another field list starts a new form
              <SettingsForm
                key={JSON.stringify(fields.map((field) => field.key))}
                fields={fields}
                packageName={packageName}
                management={management}
              />
            )
          : undefined
      }
    />
  );
}
