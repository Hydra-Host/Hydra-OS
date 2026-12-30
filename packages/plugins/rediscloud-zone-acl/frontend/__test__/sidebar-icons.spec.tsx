// @vitest-environment jsdom
import { Activity, Database } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import frontendModule from '../index';

describe('the rediscloud-zone-acl sidebar entry', () => {
  it('lists the ACLs page in the operator Operations section, for a member who holds rediscloud:status', () => {
    expect(frontendModule.slots?.['sidebar-nav']).toEqual([
      expect.objectContaining({
        label: 'RedisCloud ACLs',
        to: '/plugins/rediscloud-zone-acl',
        icon: Database,
        section: 'Operations',
        sectionIcon: Activity,
        view: 'operator',
        requiredPermission: { resource: 'rediscloud', action: 'status' },
      }),
    ]);
  });
});
