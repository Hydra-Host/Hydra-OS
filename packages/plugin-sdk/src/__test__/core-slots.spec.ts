import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CORE_SLOT_REPLACEABLE, CORE_SLOTS } from '../core-slots';

function extensionSlotIds(): string[] {
  const source = readFileSync(join(__dirname, '..', 'slots.ts'), 'utf8');
  const union = /^export type ExtensionSlot =([^;]+);$/m.exec(source)?.[1] ?? '';
  return [...union.matchAll(/\| '([a-z-]+)'/g)].map((match) => match[1] ?? '');
}

function contributionMapIds(): string[] {
  const source = readFileSync(join(__dirname, '..', 'slots.ts'), 'utf8');
  const body = /^export interface SlotContributionMap \{([^}]+)\}$/m.exec(source)?.[1] ?? '';
  return [...body.matchAll(/^ {2}'([a-z-]+)':/gm)].map((match) => match[1] ?? '');
}

describe('CORE_SLOTS', () => {
  it('defines each id of the ExtensionSlot union once, in the union order', () => {
    expect(CORE_SLOTS.map((slot) => slot.id)).toEqual(extensionSlotIds());
  });

  it('defines each key of SlotContributionMap once, in the map order', () => {
    expect(CORE_SLOTS.map((slot) => slot.id)).toEqual(contributionMapIds());
  });

  it('gives each core slot the kind of its contributions', () => {
    expect(Object.fromEntries(CORE_SLOTS.map((slot) => [slot.id, slot.kind]))).toEqual({
      'dashboard-widget': 'block',
      'sidebar-nav': 'nav.item',
      'public-navbar': 'nav.item',
      'inventory-page-extras': 'block',
      'inventory-item-cta': 'action',
      'inventory-device-provision': 'provider',
      'app-banner': 'banner',
      'deployment-header-actions': 'action',
      'deployment-overview-cards': 'block',
      'organization-settings-extras': 'block',
      'app-header-actions': 'action',
      'entity-detail-tabs': 'page',
      'app-search': 'source',
    });
  });

  it('marks only the dashboard replaceable', () => {
    const marked = Object.entries(CORE_SLOT_REPLACEABLE)
      .filter(([, replaceable]) => replaceable)
      .map(([id]) => id);

    expect(marked).toEqual(['dashboard-widget']);
  });
});
