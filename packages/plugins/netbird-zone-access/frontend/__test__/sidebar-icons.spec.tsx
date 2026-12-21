// @vitest-environment jsdom
import { Activity, ShieldCheck } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api', () => ({ client: {} }));

import frontendModule from '../index';

describe('the netbird-zone-access sidebar icons', () => {
  it('gives the Operations heading and the Zone Access entry their icons', () => {
    expect(frontendModule.slots?.['sidebar-nav']).toEqual([
      expect.objectContaining({ label: 'Zone Access', icon: ShieldCheck, section: 'Operations', sectionIcon: Activity }),
    ]);
  });
});
