import { defineFrontendModule } from '@hydrahost/plugin-sdk';
import { Activity, Database } from 'lucide-react';

import { REDISCLOUD_ACTIONS, REDISCLOUD_RESOURCE } from '../permissions';
import { RediscloudZoneAclPage } from './rediscloud-zone-acl-page';

export default defineFrontendModule({
  slots: {
    'sidebar-nav': [
      {
        label: 'RedisCloud ACLs',
        to: '/plugins/rediscloud-zone-acl',
        icon: Database,
        section: 'Operations',
        sectionIcon: Activity,
        sectionRank: 60,
        rank: 45,
        view: 'operator',
        requiredPermission: { resource: REDISCLOUD_RESOURCE, action: REDISCLOUD_ACTIONS.status },
      },
    ],
  },
  rootRoute: {
    component: RediscloudZoneAclPage,
    label: 'RedisCloud Zone ACLs',
    description: 'Review the per-zone RedisCloud ACL users, roles, and rules reconciled against the active zones.',
  },
});
