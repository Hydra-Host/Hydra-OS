import type { CoreSagaName } from '@repo/hub-zctrl-protocol';

const DEVICE_ID = '22222222-2222-2222-2222-222222222222';

const SEALED_BMC = {
  zoneId: '00000000-0000-0000-0000-000000000001',
  zoneKeyId: '00000000-0000-0000-0000-0000000000e1',
  deviceId: DEVICE_ID,
  purpose: 'BMC',
  kind: 'USER',
  keyGen: 1,
  ephPub: 'ZXBoUHViQmFzZTY0',
  ciphertext: 'Y2lwaGVydGV4dEJhc2U2NA==',
  tag: 'dGFnQmFzZTY0',
};

const BMC = { device_id: DEVICE_ID, bmc_ip: '10.0.0.1', secrets: { bmc: SEALED_BMC } };

export const CORE_WIRE_SAMPLES: Readonly<Record<CoreSagaName, Readonly<Record<string, unknown>>>> = {
  agent_revoke: { scope: 'device', device_id: DEVICE_ID, reason: 'staff' },
  bmc_reset: { ...BMC },
  commission: { ...BMC, boot_device: 'pxe', storage_layouts: { default: [{ type: 'raid1' }] } },
  deprovision: { ...BMC, tee_enabled: false, boot_device: 'pxe' },
  device_health_check: { ...BMC, primary_ip: '10.0.1.5' },
  enrich_via_pxe: {
    bmc_ip: '10.0.0.1',
    device_id: 'enrich-plan-1',
    secrets: { bmc: SEALED_BMC },
    command: 'reliable_boot',
    boot_device: 'pxe',
    live_os: 'brokkr-live-light',
  },
  gpu_validation: {
    device_id: DEVICE_ID,
    test_run_id: 'run-gpuval',
    profile: 'standard',
    tests: ['health', 'primitives.gemm'],
    expect_gpus: 8,
    image_prefix: 'registry.lan:5000/inference-benchmarks/',
    runner_tag: 'v1.0.0',
    scratch_allowlist: [{ serial: 'S1', wwn: 'eui.0001' }],
  },
  inventory_collection: { device_id: DEVICE_ID },
  network_scan: { subnet: '10.0.0.0/24' },
  power_off: { ...BMC },
  power_on: { ...BMC, boot_device: 'pxe', boot_target: 'os' },
  power_status: { ...BMC, device_id: 'power-status-job-1' },
  provision: {
    ...BMC,
    status: 'provisioning',
    tee_enabled: false,
    tee_requested: true,
    boot_device: 'pxe',
    platform: { slug: 'ubuntu-noble-tee', codename: 'noble', os_version: '24.04', os_distro: 'ubuntu', variant: 'tee' },
    device_data: {
      netplan: 'network:\n  version: 2\n',
      gpu_model: 'NVIDIA H100 80GB HBM3',
      purge_ttys: true,
      serial_port: 'ttyS1',
      serial_baud: 115200,
      device_type: 'gigabyte-g593-sd1',
      network_type: 'roce',
    },
    lifecycle_data: {
      hostname: 'test-host',
      node_desc: `H-${DEVICE_ID}`,
      disk_layouts: [{ type: 'raid1' }],
      pubkeys: ['ssh-ed25519 AAAA'],
      user_data: null,
      ipxe_url: null,
      password_hash: null,
      os_layers: [{ layer: 'ubuntu-24.04-hpc', sha256: 'a'.repeat(64), compression: 'zstd', stack_position: 0 }],
      server_token: { deployment_os_token: 'os-token', endpoint: 'https://hub.example/api/v1/bmc/phone-home' },
    },
  },
  reboot: { ...BMC, boot_device: 'pxe', boot_target: 'os' },
  redfish: { ...BMC, command: 'reliable_boot', kwargs: null },
  secret_reveal: { request_id: 'reveal-request-1', device_id: DEVICE_ID, secret: SEALED_BMC },
  sol: { ...BMC, port: 623, timeout: 300, pass_strings: [' login:'], fail_strings: ['timeout', 'grub>'] },
  sync: {},
};
