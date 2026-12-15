import { describe, expect, it } from 'vitest';
import {
  deploymentAppliedLayerFields,
  deploymentComputeFields,
  deploymentDetailFields,
  deploymentNetworkingFields,
  deploymentSshKeyFields,
  deploymentStorageFields,
} from '../columns.js';
import { type DeploymentDetail } from '../deployments.js';

const deployment: DeploymentDetail = {
  id: 'deployment-1',
  name: 'test-deployment',
  status: 'provisioned',
  powerStatus: 'on',
  location: 'test-zone',
  isLocked: false,
  project: null,
  provisionedDate: '2026-07-28T00:00:00.000Z',
  lastProvision: null,
  rescueOs: null,
  specs: {
    os: null,
    gpu: { model: null, count: null },
    cpu: { model: null, count: null, totalCores: null, totalThreads: null },
    memory: { total: null },
    storage: {
      nvmeCount: null,
      nvmeSize: null,
      ssdCount: null,
      ssdSize: null,
      hddCount: null,
      hddSize: null,
      total: 0,
    },
  },
  networking: { ipv4: null, ipv6: null, mac: null, sshCommand: null },
  sshKeys: [],
  lifecycleActions: [],
  appliedLayers: [],
  availableBaseLayers: [],
  availableComponentLayersByBase: {},
  defaultDiskLayouts: [],
};

describe('deploymentComputeFields', () => {
  it('steps memory from GB to TB at the base-2 boundary, not at 1000', () => {
    const gb = deploymentComputeFields({
      ...deployment,
      specs: { ...deployment.specs, memory: { total: 1023 } },
    });
    const tb = deploymentComputeFields({
      ...deployment,
      specs: { ...deployment.specs, memory: { total: 1024 } },
    });

    expect(gb).toContainEqual({ label: 'Memory', value: '1023 GB' });
    expect(tb).toContainEqual({ label: 'Memory', value: '1 TB' });
  });

  it('renders em-dash placeholders for a hardware-less deployment instead of omitting the section', () => {
    expect(deploymentComputeFields(deployment)).toEqual([
      { label: 'OS', value: '—' },
      { label: 'GPU Model', value: '—' },
      { label: 'GPU Count', value: '—' },
      { label: 'CPU Model', value: '—' },
      { label: 'Physical CPUs', value: '—' },
      { label: 'Total Cores', value: '—' },
      { label: 'Total Threads', value: '—' },
      { label: 'Memory', value: '—' },
    ]);
  });
});

describe('deploymentDetailFields', () => {
  it('formats project, provision date, and rescue OS', () => {
    const fields = deploymentDetailFields({
      ...deployment,
      project: { id: 'project-1', name: 'Default', isDefault: true },
      rescueOs: 'Ubuntu Rescue',
    });

    expect(fields).toContainEqual({ label: 'Project', value: 'Default (default)' });
    expect(fields.find((field) => field.label === 'Created')?.value).toBeTruthy();
    expect(fields).toContainEqual({ label: 'Rescue OS', value: 'Ubuntu Rescue' });
  });

  it.each([
    {
      name: 'a finished reprovision',
      lastProvision: { jobType: 'Reprovision', finishedAt: '2026-12-09T12:00:00.000Z' },
      label: 'Reprovisioned',
      date: 'Dec 9, 2026',
    },
    {
      name: 'a finished first provision',
      lastProvision: { jobType: 'Provision', finishedAt: '2026-11-02T12:00:00.000Z' },
      label: 'Provisioned',
      date: 'Nov 2, 2026',
    },
    { name: 'no completed install', lastProvision: null, label: 'Created', date: 'Jul 28, 2026' },
  ] as const)('labels $name and picks its date', ({ lastProvision, label, date }) => {
    const fields = deploymentDetailFields({
      ...deployment,
      provisionedDate: '2026-07-28T12:00:00.000Z',
      lastProvision,
    });

    expect(fields).toContainEqual({ label, value: date });
    expect(fields.filter((field) => ['Reprovisioned', 'Provisioned', 'Created'].includes(field.label))).toHaveLength(1);
  });
});

describe('deploymentStorageFields', () => {
  it('renders em-dash placeholders for a hardware-less deployment instead of omitting the section', () => {
    expect(deploymentStorageFields(deployment)).toEqual([
      { label: 'NVMe', value: '—' },
      { label: 'SSD', value: '—' },
      { label: 'HDD', value: '—' },
      { label: 'Total', value: '—' },
    ]);
  });

  it('formats populated storage and placeholders empty drive types', () => {
    const fields = deploymentStorageFields({
      ...deployment,
      specs: {
        ...deployment.specs,
        storage: {
          ...deployment.specs.storage,
          nvmeCount: 2,
          nvmeSize: 1024,
          total: 1024,
        },
      },
    });

    expect(fields).toEqual([
      { label: 'NVMe', value: '2x 512 GB NVMe' },
      { label: 'SSD', value: '—' },
      { label: 'HDD', value: '—' },
      { label: 'Total', value: '1 TB' },
    ]);
  });

  it('divides summed drive capacity by count before formatting, and shows real sizes never 0', () => {
    const fields = deploymentStorageFields({
      ...deployment,
      specs: {
        ...deployment.specs,
        storage: {
          nvmeCount: 2,
          nvmeSize: 8107,
          ssdCount: 1,
          ssdSize: 1788,
          hddCount: 1,
          hddSize: 18626,
          total: 28521,
        },
      },
    });

    expect(fields).toEqual([
      { label: 'NVMe', value: '2x 4 TB NVMe' },
      { label: 'SSD', value: '1x 1.7 TB SSD' },
      { label: 'HDD', value: '1x 18.2 TB HDD' },
      { label: 'Total', value: '27.9 TB' },
    ]);
  });

  it('divides a 2-drive 1 TB-each NVMe array correctly, not reporting it as 2x the per-drive size', () => {
    const fields = deploymentStorageFields({
      ...deployment,
      specs: {
        ...deployment.specs,
        storage: { ...deployment.specs.storage, nvmeCount: 2, nvmeSize: 2000, total: 2000 },
      },
    });

    expect(fields).toContainEqual({ label: 'NVMe', value: '2x 1000 GB NVMe' });
  });
});

describe('deploymentNetworkingFields', () => {
  it('returns only populated networking fields', () => {
    expect(
      deploymentNetworkingFields({
        ...deployment,
        networking: { ipv4: '192.0.2.1', ipv6: null, mac: null, sshCommand: 'ssh root@192.0.2.1' },
      }),
    ).toEqual([
      { label: 'IPv4', value: '192.0.2.1' },
      { label: 'SSH Command', value: 'ssh root@192.0.2.1' },
    ]);
  });
});

describe('deploymentSshKeyFields', () => {
  it('maps SSH keys to detail fields', () => {
    expect(
      deploymentSshKeyFields({
        ...deployment,
        sshKeys: [{ name: 'workstation', user: 'ubuntu' }],
      }),
    ).toEqual([{ label: 'workstation', value: 'ubuntu' }]);
  });
});

describe('deploymentAppliedLayerFields', () => {
  it('labels the base OS and each component by its group name', () => {
    const fields = deploymentAppliedLayerFields({
      ...deployment,
      appliedLayers: [
        { slug: 'ubuntu-noble', name: 'Ubuntu 24.04', kind: 'BASE', group: { slug: 'baseOS', name: 'Base OS Images' } },
        { slug: 'docker', name: 'Docker', kind: 'COMPONENT', group: { slug: 'miscSoftware', name: 'Misc Software' } },
      ],
    });

    expect(fields).toEqual([
      { label: 'Base OS', value: 'Ubuntu 24.04' },
      { label: 'Misc Software', value: 'Docker' },
    ]);
  });

  it('labels a base layer as the base OS', () => {
    const fields = deploymentAppliedLayerFields({
      ...deployment,
      appliedLayers: [
        { slug: 'ubuntu-22.04', name: 'Ubuntu 22.04', kind: 'BASE', group: { slug: 'baseOS', name: 'Base OS' } },
      ],
    });

    expect(fields).toEqual([{ label: 'Base OS', value: 'Ubuntu 22.04' }]);
  });

  it('returns no fields so the section is hidden when nothing was applied', () => {
    expect(deploymentAppliedLayerFields(deployment)).toEqual([]);
  });
});
