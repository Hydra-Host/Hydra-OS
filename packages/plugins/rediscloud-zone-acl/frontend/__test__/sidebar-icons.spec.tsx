// @vitest-environment jsdom
import { Database } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import frontendModule from '../index';

describe('the rediscloud-zone-acl sidebar icons', () => {
  it('gives the ACLs entry its own icon', () => {
    expect(frontendModule.slots?.['sidebar-nav']).toEqual([
      expect.objectContaining({
        label: 'RedisCloud ACLs',
        to: '/plugins/rediscloud-zone-acl',
        icon: Database,
        section: 'Networking',
      }),
    ]);
  });
});
