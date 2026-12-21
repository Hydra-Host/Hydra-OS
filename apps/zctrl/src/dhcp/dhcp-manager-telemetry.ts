import { getTelemetryMeter } from '@repo/telemetry';

import { BOOT_CODE, BOOT_CODES } from '@repo/utils';
import { getErrorMessage } from '../common/error-utils.js';
import { logDebug } from '../logger/logger.service.js';

import { latchMacWarning } from './dhcp-boot-defaults.js';
import type { DhcpLogger, DhcpServerDeps } from './dhcp-manager-types.js';
import type { PxeObserver } from './pxe-decision.js';

export interface GaugedSubnet {
  readonly cidr: string;
  readonly poolSize: number;
  activeLeaseCount(): number;
}

export interface DhcpPxeObserverDeps {
  logger: DhcpLogger;
  recordPxeDecision?: DhcpServerDeps['recordPxeDecision'];
  recordClientLease?: DhcpServerDeps['recordClientLease'];
}

// Creates the proxy_refusals counter; call before registerSubnetGauges to keep the instrument order.
export function createPxeObserver(deps: DhcpPxeObserverDeps): PxeObserver {
  const proxyRefusals = getTelemetryMeter('brokkr-bridge').createCounter('brokkr.dhcp.proxy_refusals', {
    description: 'PXE requests refused by the proxy allowlist',
  });
  const refusalWarned = new Set<string>();
  const record = deps.recordPxeDecision;
  const recordLease = deps.recordClientLease;
  return {
    onDecision: (mac, decision, mode) => {
      if (decision === 'refused-allowlist') {
        proxyRefusals.add(1);
        if (latchMacWarning(refusalWarned, mac)) {
          const spec = BOOT_CODES[BOOT_CODE.refused];
          const message = `${spec.code} ${spec.title}: ${mac} is not in the proxy allowlist. ${spec.remedy}`;
          if (spec.severity === 'error') deps.logger.error(message, { jobId: '' });
          else deps.logger.warn(message, { jobId: '' });
        }
      }
      if (record !== undefined) {
        void record(mac, decision, mode, Date.now()).catch((error) => {
          void logDebug(`DHCP PXE decision write for ${mac} failed: ${getErrorMessage(error)}`);
        });
      }
    },
    onClientLease: (mac, outcome, mode, ip) => {
      if (recordLease === undefined) return;
      void recordLease(mac, outcome, mode, ip, Date.now()).catch((error) => {
        void logDebug(`DHCP client lease write for ${mac} failed: ${getErrorMessage(error)}`);
      });
    },
  };
}

// Registered once (not per engine): `subnets` is read at collection time, so a hot-swap never
// strands the callbacks on a stale engine.
export function registerSubnetGauges(subnets: () => readonly GaugedSubnet[]): void {
  const meter = getTelemetryMeter('brokkr-bridge');
  meter
    .createObservableGauge('brokkr.dhcp.leases_active', {
      description: 'Active (non-expired) in-RAM DHCP leases, by subnet',
    })
    .addCallback((result) => {
      for (const subnet of subnets()) {
        result.observe(subnet.activeLeaseCount(), { subnet: subnet.cidr });
      }
    });
  meter
    .createObservableGauge('brokkr.dhcp.pool_size', {
      description: 'Total allocatable DHCP addresses, by subnet',
    })
    .addCallback((result) => {
      for (const subnet of subnets()) {
        result.observe(subnet.poolSize, { subnet: subnet.cidr });
      }
    });
}
