import { defineFrontendModule } from '@hydrahost/plugin-sdk';
import { Activity } from 'lucide-react';

import { GrafanaSetupPage } from './grafana-setup-page';

export default defineFrontendModule({
  slots: {
    'sidebar-nav': [
      {
        label: 'Monitoring',
        to: '/plugins/device-monitoring',
        icon: Activity,
        section: 'Operations',
        requiredPermission: { resource: 'device', action: 'read' },
      },
    ],
  },
  rootRoute: {
    component: GrafanaSetupPage,
    label: 'Monitoring',
    description: 'Connect Grafana to Brokkr device metrics with the Prometheus datasource and dashboard template',
  },
});
