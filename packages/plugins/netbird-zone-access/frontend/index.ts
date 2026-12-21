import { defineFrontendModule } from '@hydrahost/plugin-sdk';
import { Activity, ShieldCheck } from 'lucide-react';

import { NetbirdZoneAccessPage } from './netbird-zone-access-page';

export default defineFrontendModule({
  slots: {
    'sidebar-nav': [
      {
        label: 'Zone Access',
        to: '/plugins/netbird-zone-access',
        icon: ShieldCheck,
        section: 'Operations',
        sectionIcon: Activity,
        sectionRank: 60,
        rank: 40,
        view: 'operator',
        requiredPermission: { resource: 'netbird', action: 'read' },
      },
    ],
  },
  rootRoute: {
    component: NetbirdZoneAccessPage,
    label: 'NetBird Zone Access',
    description:
      'Reconcile, plan and inspect the NetBird objects of any zone, and issue just-in-time access grants across every zone.',
  },
});
