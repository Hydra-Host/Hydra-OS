// The hub picker offers only the zones of the active org, and waits while the catalog still answers for another org.
import { describe, expect, it } from 'vitest';

import { activeOrgZones } from '../global-zone-scope';

const zone = (id: string, organizationId: string) => ({ id, name: id.toUpperCase(), organizationId });

describe('activeOrgZones', () => {
  it('passes the zones of the active org through', () => {
    const zones = [zone('a', 'org-1'), zone('b', 'org-1')];
    expect(activeOrgZones(zones, 'org-1')).toBe(zones);
  });

  it('holds the catalog of another org back as still loading', () => {
    expect(activeOrgZones([zone('a', 'org-2')], 'org-1')).toBeUndefined();
  });

  it('holds an empty catalog back, because it may answer for the org being switched to', () => {
    expect(activeOrgZones([], 'org-1')).toBeUndefined();
  });
});
