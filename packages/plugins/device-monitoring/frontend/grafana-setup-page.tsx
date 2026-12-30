import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@repo/ui/components/tabs';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { Link } from '@tanstack/react-router';
import { BarChart3, ExternalLink, Info, Settings } from 'lucide-react';
import { useState } from 'react';

import { MetricsTab } from './metrics-tab';
import { MobileTabSelect } from './mobile-tab-select';

const GRAFANA_DASHBOARD_URL = 'https://grafana.com/grafana/dashboards/23839-brokkr-monitoring-bmc/';

const PROMETHEUS_DATASOURCE_PATH = `${API_PREFIX}/device-monitoring/prometheus`;

function prometheusDatasourceUrl(): string {
  if (typeof window === 'undefined' || window.location.origin === '') {
    return PROMETHEUS_DATASOURCE_PATH;
  }
  return `${window.location.origin}${PROMETHEUS_DATASOURCE_PATH}`;
}

export function GrafanaSetupPage() {
  useDocumentTitle('Monitoring');

  const [monitoringTab, setMonitoringTab] = useState('metrics');
  const prometheusUrl = prometheusDatasourceUrl();

  return (
    <div className="space-y-6">
      <Tabs value={monitoringTab} onValueChange={(value) => setMonitoringTab(String(value))} className="space-y-4">
        <MobileTabSelect
          tabs={[
            { name: 'Metrics', value: 'metrics' },
            { name: 'Monitoring with Grafana', value: 'grafana' },
          ]}
          value={monitoringTab}
          onValueChange={setMonitoringTab}
        />
        <div className="hidden sm:block">
          <TabsList>
            <TabsTrigger value="metrics">Metrics</TabsTrigger>
            <TabsTrigger value="grafana">Monitoring with Grafana</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="metrics" className="space-y-4">
          <MetricsTab enabled={monitoringTab === 'metrics'} />
        </TabsContent>

        <TabsContent value="grafana" className="space-y-4">
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <BarChart3 className="text-accent h-5 w-5" />
                <CardTitle>Monitoring with Grafana</CardTitle>
              </div>
              <CardDescription>
                Set up comprehensive monitoring dashboards with our pre-built Grafana template
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid gap-6">
                <div className="flex items-start gap-3">
                  <div className="border-accent bg-accent/10 text-accent flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border text-sm font-medium">
                    1
                  </div>
                  <div>
                    <p className="text-lg font-medium">Download Dashboard Template</p>
                    <p className="text-muted-foreground mb-3 text-sm">
                      Get the pre-configured Brokkr monitoring dashboard
                    </p>
                    <Button variant="outline" size="sm" asChild>
                      <a href={GRAFANA_DASHBOARD_URL} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="mr-2 h-4 w-4" />
                        Download Template
                      </a>
                    </Button>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <div className="border-accent bg-accent/10 text-accent flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border text-sm font-medium">
                    2
                  </div>
                  <div className="flex-1">
                    <p className="text-lg font-medium">Configure Prometheus Data Source</p>
                    <p className="text-muted-foreground mb-3 text-sm">
                      Add Brokkr as a data source in your Grafana instance
                    </p>
                    <div className="border-border bg-muted text-text-primary space-y-2 rounded-sm border p-4 font-mono text-sm break-all">
                      <div>
                        <strong>URL:</strong> {prometheusUrl}
                      </div>
                      <div>
                        <strong>HTTP Method:</strong> POST
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <strong>Header:</strong> X-API-KEY
                        <Button variant="outline" size="sm" asChild className="ml-2">
                          <Link to="/organizations/api-keys">
                            <Settings className="mr-1 h-3 w-3" />
                            Get API Key
                          </Link>
                        </Button>
                      </div>
                    </div>
                    <p className="text-muted-foreground mt-3 text-sm">
                      The API key must hold the device:read permission.
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <div className="border-accent bg-accent/10 text-accent flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border text-sm font-medium">
                    3
                  </div>
                  <div>
                    <p className="text-lg font-medium">Import Dashboard</p>
                    <p className="text-muted-foreground text-sm">
                      Upload the JSON template to your Grafana instance and start monitoring your devices
                    </p>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent>
              <div className="flex items-start gap-3">
                <Info className="text-accent mt-0.5 h-5 w-5 shrink-0" />
                <div>
                  <p className="font-medium">Data Retention Policy</p>
                  <p className="text-muted-foreground text-sm">
                    Monitoring data is available for the <strong>last 36 hours</strong> only. For longer-term
                    monitoring, consider setting up your own data collection and storage solution.
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
