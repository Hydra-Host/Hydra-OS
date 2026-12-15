import { deploymentProvisionFact } from '@repo/api-client';
import type { TableColumn } from '../../tui/components/table-renderer.js';
import { formatDate, formatSizeGB, formatStorageLine } from '../../ui/format.js';
import type { DeploymentDetail, DeploymentListItem, DeploymentProject } from './deployments.js';

export const deploymentListColumns: TableColumn<DeploymentListItem>[] = [
  { header: 'Project', accessor: (r) => r.project },
  { header: 'Name', accessor: (r) => r.name },
  { header: 'ID', accessor: (r) => r.id },
  { header: 'Status', accessor: (r) => r.status },
  { header: 'Power', accessor: (r) => r.powerStatus },
  { header: 'IPv4', accessor: (r) => r.ipv4 ?? '—' },
];

export const projectListColumns: TableColumn<DeploymentProject>[] = [
  { header: 'ID', accessor: (r) => r.id, width: 36 },
  { header: 'Name', accessor: (r) => r.name },
  { header: 'Default', accessor: (r) => (r.isDefault ? '✓' : '✗'), width: 8 },
  { header: 'Deployments', accessor: (r) => String(r.deploymentCount), width: 12 },
];

export function deploymentDetailFields(d: DeploymentDetail): { label: string; value: string }[] {
  return [
    { label: 'Status', value: d.status },
    { label: 'Power', value: d.powerStatus },
    { label: 'Location', value: d.location },
    { label: 'Locked', value: d.isLocked ? 'Yes' : 'No' },
    { label: 'Project', value: d.project ? `${d.project.name}${d.project.isDefault ? ' (default)' : ''}` : '—' },
    provisionField(d),
    ...(d.rescueOs ? [{ label: 'Rescue OS', value: d.rescueOs }] : []),
  ];
}

function provisionField(d: DeploymentDetail): { label: string; value: string } {
  const fact = deploymentProvisionFact({
    lastProvision: d.lastProvision,
    customer: { provisionedDate: d.provisionedDate },
  });
  return { label: fact.label, value: fact.at === null ? '—' : formatDate(fact.at) };
}

export function deploymentComputeFields(d: DeploymentDetail): { label: string; value: string }[] {
  return [
    { label: 'OS', value: d.specs.os ?? '—' },
    { label: 'GPU Model', value: d.specs.gpu.model ?? '—' },
    { label: 'GPU Count', value: d.specs.gpu.count != null ? String(d.specs.gpu.count) : '—' },
    { label: 'CPU Model', value: d.specs.cpu.model ?? '—' },
    { label: 'Physical CPUs', value: d.specs.cpu.count != null ? String(d.specs.cpu.count) : '—' },
    { label: 'Total Cores', value: d.specs.cpu.totalCores != null ? String(d.specs.cpu.totalCores) : '—' },
    { label: 'Total Threads', value: d.specs.cpu.totalThreads != null ? String(d.specs.cpu.totalThreads) : '—' },
    { label: 'Memory', value: formatSizeGB(d.specs.memory.total) },
  ];
}

export function deploymentAppliedLayerFields(d: DeploymentDetail): { label: string; value: string }[] {
  return d.appliedLayers.map((l) => ({ label: l.kind === 'COMPONENT' ? l.group.name : 'Base OS', value: l.name }));
}

export function deploymentStorageFields(d: DeploymentDetail): { label: string; value: string }[] {
  return [
    { label: 'NVMe', value: formatStorageLine(d.specs.storage.nvmeCount, d.specs.storage.nvmeSize, 'NVMe') ?? '—' },
    { label: 'SSD', value: formatStorageLine(d.specs.storage.ssdCount, d.specs.storage.ssdSize, 'SSD') ?? '—' },
    { label: 'HDD', value: formatStorageLine(d.specs.storage.hddCount, d.specs.storage.hddSize, 'HDD') ?? '—' },
    { label: 'Total', value: formatSizeGB(d.specs.storage.total) },
  ];
}

export function deploymentNetworkingFields(d: DeploymentDetail): { label: string; value: string }[] {
  const fields: { label: string; value: string }[] = [];
  if (d.networking.ipv4) fields.push({ label: 'IPv4', value: d.networking.ipv4 });
  if (d.networking.ipv6) fields.push({ label: 'IPv6', value: d.networking.ipv6 });
  if (d.networking.mac) fields.push({ label: 'MAC', value: d.networking.mac });
  if (d.networking.sshCommand) fields.push({ label: 'SSH Command', value: d.networking.sshCommand });
  return fields;
}

export function deploymentSshKeyFields(d: DeploymentDetail): { label: string; value: string }[] {
  if (d.sshKeys.length === 0) return [];
  return d.sshKeys.map((k) => ({
    label: k.name,
    value: k.user,
  }));
}

type LifecycleAction = DeploymentDetail['lifecycleActions'][number];

export const lifecycleActionColumns: TableColumn<LifecycleAction>[] = [
  { header: 'Action', accessor: (r) => r.actionType, width: 18 },
  { header: 'By', accessor: (r) => r.performedByName, width: 24 },
  { header: 'Source', accessor: (r) => r.source, width: 10 },
  { header: 'Date', accessor: (r) => formatDate(r.performedAt), width: 14 },
];
