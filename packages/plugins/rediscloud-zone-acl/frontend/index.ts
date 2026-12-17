import { defineFrontendModule } from '@hydrahost/plugin-sdk';
import { Database } from 'lucide-react';

import { RediscloudZoneAclPage } from './rediscloud-zone-acl-page';

export default defineFrontendModule({
  slots: {
    'sidebar-nav': [
      { label: 'RedisCloud ACLs', to: '/plugins/rediscloud-zone-acl', icon: Database, section: 'Networking' },
    ],
  },
  rootRoute: {
    component: RediscloudZoneAclPage,
    label: 'RedisCloud Zone ACLs',
    description: 'Review the per-zone RedisCloud ACL users, roles, and rules reconciled against the active zones.',
  },
});
