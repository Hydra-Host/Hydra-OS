import { type CapabilityItem, isCapabilityItem } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

import { type GrantSetting, type HydraosConfigEntry, labelEntry } from './hydraos-config.js';

export const OVERLAY_KINDS = ['ENABLED', 'SETTINGS', 'GRANTS'] as const;
export type OverlayKind = (typeof OVERLAY_KINDS)[number];

const OVERLAY_VARIABLE = new RegExp(`^HYDRAOS_PLUGIN_(.+)_(${OVERLAY_KINDS.join('|')})$`);

const overlaySettingsSchema = z.record(z.unknown());

export interface OverlayValue {
  enabled?: boolean;
  settings?: Record<string, unknown>;
  grants?: CapabilityItem[];
  // pieces of a GRANTS variable that are not <kind>:<value>; the grant table reports them at boot
  invalidGrants?: string[];
  variables: string[];
}

export interface InvalidGrant {
  variable: string;
  piece: string;
}

export function overlayKey(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

export function overlayVariable(id: string, kind: OverlayKind): string {
  return `HYDRAOS_PLUGIN_${overlayKey(id)}_${kind}`;
}

export function readOverlay(env: NodeJS.ProcessEnv): Map<string, OverlayValue> {
  const overlay = new Map<string, OverlayValue>();
  for (const [name, raw] of Object.entries(env)) {
    const match = OVERLAY_VARIABLE.exec(name);
    const key = match?.[1];
    if (key === undefined || raw === undefined || raw.trim() === '') continue;
    const value = overlay.get(key) ?? { variables: [] };
    if (match?.[2] === 'ENABLED') value.enabled = parseEnabled(name, raw);
    else if (match?.[2] === 'SETTINGS') value.settings = parseSettings(name, raw);
    else if (match?.[2] === 'GRANTS') {
      const parsed = parseGrants(raw);
      value.grants = parsed.grants;
      if (parsed.invalid.length > 0) value.invalidGrants = parsed.invalid;
    }
    value.variables.push(name);
    overlay.set(key, value);
  }
  return overlay;
}

export function overlayEntry(
  packageName: string,
  id: string,
  value: OverlayValue,
  labelOf: (variable: string) => string = (variable) => variable,
): HydraosConfigEntry {
  const settingsLabel = labelOf(overlayVariable(id, 'SETTINGS'));
  return labelEntry(
    {
      package: packageName,
      ...(value.enabled === undefined ? {} : { enabled: value.enabled }),
      settings: value.settings ?? {},
    },
    // the package label names the variable that was set, so a settings-only overlay does not cite _ENABLED
    value.enabled === undefined ? settingsLabel : labelOf(overlayVariable(id, 'ENABLED')),
    settingsLabel,
  );
}

export function overlayGrants(
  id: string,
  value: OverlayValue,
  labelOf: (variable: string) => string = (variable) => variable,
): GrantSetting[] {
  const layer = labelOf(overlayVariable(id, 'GRANTS'));
  return (value.grants ?? []).map((item) => ({ pluginId: id, item, layer }));
}

export function invalidOverlayGrants(overlay: ReadonlyMap<string, OverlayValue>): InvalidGrant[] {
  return [...overlay].flatMap(([key, value]) =>
    (value.invalidGrants ?? []).map((piece) => ({ variable: `HYDRAOS_PLUGIN_${key}_GRANTS`, piece })),
  );
}

export function assertDistinctOverlayKeys(ids: readonly string[]): void {
  const owners = new Map<string, string>();
  for (const id of ids) {
    const key = overlayKey(id);
    const owner = owners.get(key);
    if (owner !== undefined && owner !== id) {
      throw new Error(`plugin ids "${owner}" and "${id}" both map to HYDRAOS_PLUGIN_${key}_*; rename one`);
    }
    owners.set(key, id);
  }
}

export function unmatchedOverlayVariables(
  overlay: ReadonlyMap<string, OverlayValue>,
  ids: readonly string[],
): string[] {
  const keys = new Set(ids.map(overlayKey));
  return [...overlay].flatMap(([key, value]) => (keys.has(key) ? [] : value.variables));
}

function parseEnabled(name: string, raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

function parseSettings(name: string, raw: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // V8 quotes part of the input in some parse errors, and settings can carry secrets.
    throw new Error(`${name} is not a JSON object: invalid JSON`);
  }
  const parsed = overlaySettingsSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${name} is not a JSON object: ${parsed.error.issues[0]?.message ?? 'invalid value'}`);
  }
  return parsed.data;
}

function parseGrants(raw: string): { grants: CapabilityItem[]; invalid: string[] } {
  const pieces = raw
    .split(',')
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '');
  return {
    grants: pieces.filter(isCapabilityItem),
    invalid: [...new Set(pieces.filter((piece) => !isCapabilityItem(piece)))],
  };
}
