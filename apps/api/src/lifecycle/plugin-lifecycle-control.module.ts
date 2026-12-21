import {
  PLUGIN_COMMISSIONING_REQUESTS,
  PLUGIN_DEVICE_OPS_REQUESTS,
  PLUGIN_DHCP_REQUESTS,
  PLUGIN_DNS_REQUESTS,
  PLUGIN_FIREWALL_RENDERER,
  PLUGIN_LIFECYCLE,
  PLUGIN_LIFECYCLE_REQUESTS,
  PLUGIN_LIVE_OS_SETTINGS,
  PLUGIN_NETPLAN_PUBLISHER,
  PLUGIN_NETPLAN_RENDERER,
  PLUGIN_SERVER_DIAGNOSTICS,
} from '@hydrahost/plugin-sdk';
import { Global, Module } from '@nestjs/common';

import { CommissioningModule } from 'src/commissioning/commissioning.module';
import { HostPluginCommissioningRequests } from 'src/commissioning/host-plugin-commissioning-requests';
import { HostPluginFirewallRenderer } from 'src/devices/firewall/host-plugin-firewall-renderer';
import { FirewallModule } from 'src/devices/firewall/module';
import { HostPluginNetplanRenderer } from 'src/devices/netplan/host-plugin-netplan-renderer';
import { NetplanModule } from 'src/devices/netplan/netplan.module';
import { HeartbeatMonitorModule } from 'src/heartbeat-monitor/heartbeat-monitor.module';
import { DeviceRecordModule } from 'src/zctrl/device-record/device-record.module';
import { DhcpConfigModule } from 'src/zctrl/dhcp/dhcp-config.module';
import { HostPluginDhcpRequests } from 'src/zctrl/dhcp/host-plugin-dhcp-requests';
import { DnsConfigModule } from 'src/zctrl/dns/dns-config.module';
import { DnsRecordsModule } from 'src/zctrl/dns/dns-records.module';
import { HostPluginDnsRequests } from 'src/zctrl/dns/host-plugin-dns-requests';
import { HostPluginNetplanPublisher } from 'src/zctrl/netplan/host-plugin-netplan-publisher';
import { NetplanModule as ZctrlNetplanModule } from 'src/zctrl/netplan/netplan.module';
import { HostPluginDeviceOpsRequests } from './host-plugin-device-ops-requests';
import { HostPluginLifecycleControl } from './host-plugin-lifecycle-control';
import { HostPluginLifecycleRequests } from './host-plugin-lifecycle-requests';
import { HostPluginLiveOsSettings } from './host-plugin-live-os-settings';
import { HostPluginServerDiagnostics } from './host-plugin-server-diagnostics';
import { LifecycleModule } from './lifecycle.module';

@Global()
@Module({
  imports: [
    LifecycleModule,
    NetplanModule,
    ZctrlNetplanModule,
    FirewallModule,
    HeartbeatMonitorModule,
    DeviceRecordModule,
    CommissioningModule,
    DhcpConfigModule,
    DnsConfigModule,
    DnsRecordsModule,
  ],
  providers: [
    HostPluginLifecycleControl,
    HostPluginLifecycleRequests,
    HostPluginDeviceOpsRequests,
    HostPluginDhcpRequests,
    HostPluginDnsRequests,
    HostPluginNetplanRenderer,
    HostPluginNetplanPublisher,
    HostPluginFirewallRenderer,
    HostPluginLiveOsSettings,
    HostPluginServerDiagnostics,
    { provide: PLUGIN_LIFECYCLE, useExisting: HostPluginLifecycleControl },
    { provide: PLUGIN_LIFECYCLE_REQUESTS, useExisting: HostPluginLifecycleRequests },
    { provide: PLUGIN_DEVICE_OPS_REQUESTS, useExisting: HostPluginDeviceOpsRequests },
    { provide: PLUGIN_COMMISSIONING_REQUESTS, useExisting: HostPluginCommissioningRequests },
    { provide: PLUGIN_DHCP_REQUESTS, useExisting: HostPluginDhcpRequests },
    { provide: PLUGIN_DNS_REQUESTS, useExisting: HostPluginDnsRequests },
    { provide: PLUGIN_NETPLAN_RENDERER, useExisting: HostPluginNetplanRenderer },
    { provide: PLUGIN_NETPLAN_PUBLISHER, useExisting: HostPluginNetplanPublisher },
    { provide: PLUGIN_FIREWALL_RENDERER, useExisting: HostPluginFirewallRenderer },
    { provide: PLUGIN_LIVE_OS_SETTINGS, useExisting: HostPluginLiveOsSettings },
    { provide: PLUGIN_SERVER_DIAGNOSTICS, useExisting: HostPluginServerDiagnostics },
  ],
  exports: [
    PLUGIN_LIFECYCLE,
    PLUGIN_LIFECYCLE_REQUESTS,
    PLUGIN_DEVICE_OPS_REQUESTS,
    PLUGIN_COMMISSIONING_REQUESTS,
    PLUGIN_DHCP_REQUESTS,
    PLUGIN_DNS_REQUESTS,
    PLUGIN_NETPLAN_RENDERER,
    PLUGIN_NETPLAN_PUBLISHER,
    PLUGIN_FIREWALL_RENDERER,
    PLUGIN_LIVE_OS_SETTINGS,
    PLUGIN_SERVER_DIAGNOSTICS,
  ],
})
export class PluginLifecycleControlModule {}
