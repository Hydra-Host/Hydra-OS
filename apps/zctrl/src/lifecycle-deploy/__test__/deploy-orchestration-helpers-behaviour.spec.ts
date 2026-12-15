// Pins the deploy orchestration helpers (os layers, arch, disk layouts, permanent-error mapping) directly and through
// DeployOrchestrationService with a fake dispatch that validates outputs like the real dispatch boundary.
import { describe, expect, it, vi } from 'vitest';

import { validateOperationOutput } from '@repo/agent-channel-server';

import { NonRetryableSagaError } from '../../saga-framework/saga-runner.service.js';
import { CloudInitPayloadError } from '../cloud-init-payload.js';
import {
  type DeployDispatchFn,
  DeployOrchestrationService,
  type OsPayload,
  type PreparedStorage,
  diskLayoutsForAgent,
  parseOsLayers,
  toCurtinArch,
} from '../deploy-orchestration.service.js';
import { HTTPSLayerConfigError, HTTPSLayerError } from '../https-layer.service.js';

const SHA = 'a'.repeat(64);

interface CapturedError {
  type: string;
  name: string;
  message: string;
}

function describeError(e: unknown): CapturedError {
  if (e instanceof Error) return { type: e.constructor.name, name: e.name, message: e.message };
  return { type: typeof e, name: '', message: String(e) };
}

function captureError(fn: () => unknown): CapturedError {
  try {
    fn();
  } catch (e) {
    return describeError(e);
  }
  throw new Error('expected a throw');
}

async function captureAsyncError(fn: () => Promise<unknown>): Promise<CapturedError> {
  try {
    await fn();
  } catch (e) {
    return describeError(e);
  }
  throw new Error('expected a throw');
}

interface DispatchCall {
  deviceId: string;
  operation: string;
  input: unknown;
  options: { jobId?: string; timeoutS?: number } | undefined;
}

function boundaryDispatch(responses: Readonly<Record<string, unknown>>, calls: DispatchCall[]): DeployDispatchFn {
  return async (deviceId, operation, input, options) => {
    calls.push({ deviceId, operation, input, options });
    return validateOperationOutput(operation, responses[operation]);
  };
}

function rejectingDispatch(error: unknown, calls: DispatchCall[]): DeployDispatchFn {
  return async (deviceId, operation, input, options) => {
    calls.push({ deviceId, operation, input, options });
    throw error;
  };
}

function service(dispatch: DeployDispatchFn): DeployOrchestrationService {
  return new DeployOrchestrationService('job-1', { normalizeNetplanYaml: (s) => s, dispatch });
}

function layer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { layer: 'base', sha256: SHA, compression: 'zstd', stack_position: 0, ...overrides };
}

describe('parseOsLayers', () => {
  it('returns null for null and undefined', () => {
    expect(parseOsLayers(null)).toBeNull();
    expect(parseOsLayers(undefined)).toBeNull();
  });

  it('returns the same array for valid entries, keeping extra keys', () => {
    const input = [layer(), layer({ layer: 'gpu', compression: 'gzip', stack_position: 1, extra: true })];
    expect(parseOsLayers(input)).toBe(input);
    const empty: unknown[] = [];
    expect(parseOsLayers(empty)).toBe(empty);
  });

  function* layerGenerator(): Generator<Record<string, unknown>> {
    yield layer();
  }

  it.each([
    ['string', 'base'],
    ['empty string', ''],
    ['object', { 0: layer() }],
    ['Set', new Set([layer()])],
    ['Map', new Map([[0, layer()]])],
    ['generator', layerGenerator()],
    ['number', 0],
    ['false', false],
  ])('rejects a non-list %s', (_name, value) => {
    expect(captureError(() => parseOsLayers(value))).toEqual({
      type: 'Error',
      name: 'Error',
      message: 'os_layers must be a list',
    });
  });

  it.each([
    ['string entry', ['base'], 'os_layers[0] must be a dict'],
    ['null entry', [null], 'os_layers[0] must be a dict'],
    ['array entry', [[]], 'os_layers[0] must be a dict'],
    ['second entry', [layer(), 5], 'os_layers[1] must be a dict'],
    [
      'missing layer',
      [{ sha256: SHA, compression: 'zstd', stack_position: 0 }],
      "os_layers[0] missing required key 'layer'",
    ],
    ['missing all keys', [{}], "os_layers[0] missing required key 'layer'"],
    [
      'missing sha256',
      [{ layer: 'b', compression: 'zstd', stack_position: 0 }],
      "os_layers[0] missing required key 'sha256'",
    ],
    [
      'missing compression',
      [{ layer: 'b', sha256: SHA, stack_position: 0 }],
      "os_layers[0] missing required key 'compression'",
    ],
    [
      'missing stack_position',
      [{ layer: 'b', sha256: SHA, compression: 'zstd' }],
      "os_layers[0] missing required key 'stack_position'",
    ],
    ['empty layer', [layer({ layer: '' })], 'os_layers[0].layer must be a non-empty string'],
    ['numeric layer', [layer({ layer: 5 })], 'os_layers[0].layer must be a non-empty string'],
    ['empty sha256', [layer({ sha256: '' })], 'os_layers[0].sha256 must be a non-empty string'],
    ['null sha256', [layer({ sha256: null })], 'os_layers[0].sha256 must be a non-empty string'],
    [
      'uppercase sha256',
      [layer({ sha256: 'A'.repeat(64) })],
      `os_layers[0].sha256 must be 64 lowercase hex chars (got '${'A'.repeat(64)}')`,
    ],
    [
      'short sha256',
      [layer({ sha256: 'a'.repeat(63) })],
      `os_layers[0].sha256 must be 64 lowercase hex chars (got '${'a'.repeat(63)}')`,
    ],
    [
      'non-hex sha256',
      [layer({ sha256: 'g'.repeat(64) })],
      `os_layers[0].sha256 must be 64 lowercase hex chars (got '${'g'.repeat(64)}')`,
    ],
    [
      'unsupported compression',
      [layer({ compression: 'xz' })],
      "os_layers[0].compression must be one of ['gzip', 'zstd']",
    ],
    [
      'prototype-key compression',
      [layer({ compression: 'toString' })],
      "os_layers[0].compression must be one of ['gzip', 'zstd']",
    ],
    ['numeric compression', [layer({ compression: 1 })], "os_layers[0].compression must be one of ['gzip', 'zstd']"],
    ['fractional position', [layer({ stack_position: 1.5 })], 'os_layers[0].stack_position must be an int'],
    ['string position', [layer({ stack_position: '1' })], 'os_layers[0].stack_position must be an int'],
    ['NaN position', [layer({ stack_position: Number.NaN })], 'os_layers[0].stack_position must be an int'],
    [
      'second entry bad position',
      [layer(), layer({ stack_position: null })],
      'os_layers[1].stack_position must be an int',
    ],
  ])('rejects %s', (_name, value, message) => {
    expect(captureError(() => parseOsLayers(value))).toEqual({ type: 'Error', name: 'Error', message });
  });
});

describe('toCurtinArch', () => {
  it('maps the known kernel arches', () => {
    expect(toCurtinArch('x86_64')).toBe('amd64');
    expect(toCurtinArch('aarch64')).toBe('arm64');
  });

  it.each([
    ['amd64', 'unsupported architecture from agent: "amd64"'],
    ['X86_64', 'unsupported architecture from agent: "X86_64"'],
    ['toString', 'unsupported architecture from agent: "toString"'],
    ['', 'unsupported architecture from agent: ""'],
    [undefined, 'unsupported architecture from agent: undefined'],
    [null, 'unsupported architecture from agent: null'],
    [64, 'unsupported architecture from agent: 64'],
  ])('rejects %j', (arch, message) => {
    expect(captureError(() => toCurtinArch(arch))).toEqual({
      type: 'NonRetryableSagaError',
      name: 'NonRetryableSagaError',
      message,
    });
  });
});

describe('diskLayoutsForAgent', () => {
  it('renames format to fs_type, defaults wipe and keeps key order', () => {
    const input = [
      { mountpoint: '/', format: 'ext4', disks: ['sda'] },
      { mountpoint: '/data', disks: ['sdb'], wipe: false },
      { format: undefined, wipe: 'yes' },
    ];
    const out = diskLayoutsForAgent(input);
    expect(out).toEqual([
      { mountpoint: '/', disks: ['sda'], fs_type: 'ext4', wipe: true },
      { mountpoint: '/data', disks: ['sdb'], wipe: false },
      { fs_type: undefined, wipe: 'yes' },
    ]);
    expect(out.map((e) => Object.keys(e))).toEqual([
      ['mountpoint', 'disks', 'fs_type', 'wipe'],
      ['mountpoint', 'disks', 'wipe'],
      ['wipe', 'fs_type'],
    ]);
    expect(input[0]).toEqual({ mountpoint: '/', format: 'ext4', disks: ['sda'] });
  });

  it('returns a new empty list for no layouts', () => {
    expect(diskLayoutsForAgent([])).toEqual([]);
  });
});

describe('permanent deploy errors through prepareStorage', () => {
  const layouts = (): Record<string, unknown>[] => [{ mountpoint: '/', disks: ['sda'] }];

  it.each([
    [
      'CloudInitPayloadError',
      new CloudInitPayloadError('bad cloud-init'),
      'NonRetryableSagaError',
      'Storage preparation failed: bad cloud-init',
    ],
    [
      'HTTPSLayerConfigError',
      new HTTPSLayerConfigError('bad layer config'),
      'NonRetryableSagaError',
      'Storage preparation failed: bad layer config',
    ],
    [
      'HTTPSLayerError',
      new HTTPSLayerError('layer fetch'),
      'DeployOrchestrationError',
      'Storage preparation failed: layer fetch',
    ],
    ['Error', new Error('boom'), 'DeployOrchestrationError', 'Storage preparation failed: boom'],
    ['TypeError', new TypeError('bad type'), 'DeployOrchestrationError', 'Storage preparation failed: bad type'],
    ['string', 'plain', 'DeployOrchestrationError', 'Storage preparation failed: plain'],
  ])('maps %s', async (_name, error, type, message) => {
    const calls: DispatchCall[] = [];
    const result = await captureAsyncError(() =>
      service(rejectingDispatch(error, calls)).prepareStorage({ deviceId: 'dev-1', diskLayouts: layouts() }),
    );
    expect(result).toEqual({ type, name: type, message });
    expect(calls.map((c) => c.operation)).toEqual(['storage.detectExistingVolumeGroups']);
  });

  it('rethrows a NonRetryableSagaError unchanged', async () => {
    const original = new NonRetryableSagaError('already permanent');
    const caught = await service(rejectingDispatch(original, []))
      .prepareStorage({ deviceId: 'dev-1', diskLayouts: layouts() })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(caught).toBe(original);
  });
});

describe('disk layout parsing through DeployOrchestrationService', () => {
  const platform = { os_distro: 'ubuntu' };

  it('sorts layouts by mountpoint length', async () => {
    const target = await service(rejectingDispatch(new Error('unused'), [])).resolveDeployTarget({
      deviceId: 'dev-1',
      platform,
      lifecycleData: {
        disk_layouts: [{ mountpoint: '/boot/efi' }, { mountpoint: '/' }, {}, { mountpoint: ['a', 'b'] }],
      },
    });
    expect(target.disk_layouts).toEqual([
      {},
      { mountpoint: '/' },
      { mountpoint: ['a', 'b'] },
      { mountpoint: '/boot/efi' },
    ]);
    expect(target.os_payload.disk_layouts).toBe(target.disk_layouts);
  });

  it.each([
    ['missing key', {}, []],
    ['empty string', { disk_layouts: '' }, ''],
    ['empty list', { disk_layouts: [] }, []],
    ['empty object', { disk_layouts: {} }, {}],
  ])('passes %s through unsorted', async (_name, lifecycleData, expected) => {
    const target = await service(rejectingDispatch(new Error('unused'), [])).resolveDeployTarget({
      deviceId: 'dev-1',
      platform,
      lifecycleData,
    });
    expect(target.disk_layouts).toEqual(expected);
  });

  it.each([
    ['non-iterable number', { disk_layouts: 5 }, 'TypeError', 'TypeError', "'number' object is not iterable"],
    ['non-iterable boolean', { disk_layouts: true }, 'TypeError', 'TypeError', "'boolean' object is not iterable"],
    ['string entries', { disk_layouts: 'ab' }, 'Error', 'TypeError', 'expected a record in disk_layouts, got string'],
    ['object keys', { disk_layouts: { a: 1 } }, 'Error', 'TypeError', 'expected a record in disk_layouts, got string'],
    ['array entry', { disk_layouts: [[]] }, 'Error', 'TypeError', 'expected a record in disk_layouts, got Array'],
    ['null entry', { disk_layouts: [null] }, 'Error', 'TypeError', 'expected a record in disk_layouts, got null'],
    [
      'numeric mountpoint',
      { disk_layouts: [{ mountpoint: 5 }] },
      'TypeError',
      'TypeError',
      'expected string | array | object for length check, got number',
    ],
    [
      'null mountpoint',
      { disk_layouts: [{ mountpoint: null }] },
      'TypeError',
      'TypeError',
      'expected string | array | object for length check, got null',
    ],
    [
      'explicit null',
      { disk_layouts: null },
      'TypeError',
      'TypeError',
      'expected string | array | object for length check, got null',
    ],
    [
      'zero',
      { disk_layouts: 0 },
      'TypeError',
      'TypeError',
      'expected string | array | object for length check, got number',
    ],
    [
      'false',
      { disk_layouts: false },
      'TypeError',
      'TypeError',
      'expected string | array | object for length check, got boolean',
    ],
    [
      'os_layers checked before the null length check',
      { disk_layouts: null, os_layers: 'x' },
      'Error',
      'Error',
      'os_layers must be a list',
    ],
    [
      'disk layouts checked before os_layers',
      { disk_layouts: 5, os_layers: 'x' },
      'TypeError',
      'TypeError',
      "'number' object is not iterable",
    ],
  ])('throws for %s', async (_name, lifecycleData, type, name, message) => {
    const calls: DispatchCall[] = [];
    const result = await captureAsyncError(() =>
      service(rejectingDispatch(new Error('unused'), calls)).resolveDeployTarget({
        deviceId: 'dev-1',
        platform,
        lifecycleData,
      }),
    );
    expect(result).toEqual({ type, name, message });
    expect(calls).toEqual([]);
  });

  it('rejects malformed resolved layouts after resolveDisks and before UEFI detection', async () => {
    const calls: DispatchCall[] = [];
    const dispatch = boundaryDispatch(
      {
        'storage.detectExistingVolumeGroups': { volume_group_names: [] },
        'storage.detectExistingRaidArrays': { md_device_names: [] },
        'storage.resolveDisks': { layouts: [{ disks: ['sda'], size_bytes: 100, wipe: true }] },
      },
      calls,
    );
    const result = await captureAsyncError(() =>
      service(dispatch).prepareStorage({
        deviceId: 'dev-1',
        diskLayouts: [{ mountpoint: '/', format: 'ext4', disks: ['wwn-1'] }],
      }),
    );
    const issues = JSON.stringify(
      [
        {
          code: 'invalid_type',
          expected: 'string',
          received: 'undefined',
          path: [0, 'mountpoint'],
          message: 'Required',
        },
      ],
      null,
      2,
    );
    expect(result).toEqual({
      type: 'DeployOrchestrationError',
      name: 'DeployOrchestrationError',
      message: `Storage preparation failed: storage.resolveDisks returned malformed layouts: ${issues}`,
    });
    expect(calls).toEqual([
      {
        deviceId: 'dev-1',
        operation: 'storage.detectExistingVolumeGroups',
        input: {},
        options: { jobId: 'job-1', timeoutS: 30 },
      },
      {
        deviceId: 'dev-1',
        operation: 'storage.detectExistingRaidArrays',
        input: {},
        options: { jobId: 'job-1', timeoutS: 30 },
      },
      {
        deviceId: 'dev-1',
        operation: 'storage.resolveDisks',
        input: { disk_layouts: [{ mountpoint: '/', disks: ['wwn-1'], fs_type: 'ext4', wipe: true }] },
        options: { jobId: 'job-1', timeoutS: 30 },
      },
    ]);
  });

  it('rejects a resolved layout without a size before UEFI detection', async () => {
    const calls: DispatchCall[] = [];
    const dispatch = boundaryDispatch(
      {
        'storage.detectExistingVolumeGroups': { volume_group_names: [] },
        'storage.detectExistingRaidArrays': { md_device_names: [] },
        'storage.resolveDisks': { layouts: [{ mountpoint: '/', disks: ['sda'], size_bytes: 0, wipe: true }] },
      },
      calls,
    );
    const result = await captureAsyncError(() =>
      service(dispatch).prepareStorage({ deviceId: 'dev-1', diskLayouts: [{ mountpoint: '/', disks: ['wwn-1'] }] }),
    );
    expect(result).toEqual({
      type: 'DeployOrchestrationError',
      name: 'DeployOrchestrationError',
      message:
        'Storage preparation failed: storage.resolveDisks did not return a size for mountpoint "/"; disk identifiers ["wwn-1"] may be unreachable on the device',
    });
    expect(calls.map((c) => c.operation)).toEqual([
      'storage.detectExistingVolumeGroups',
      'storage.detectExistingRaidArrays',
      'storage.resolveDisks',
    ]);
  });
});

function looseDispatch(responses: Readonly<Record<string, unknown>>, calls: DispatchCall[]): DeployDispatchFn {
  const dispatch = vi.fn();
  dispatch.mockImplementation(
    async (deviceId: string, operation: string, input: unknown, options?: { jobId?: string; timeoutS?: number }) => {
      calls.push({ deviceId, operation, input, options });
      if (!(operation in responses)) throw new Error(`unexpected operation ${operation}`);
      return responses[operation];
    },
  );
  return dispatch;
}

function deployPayload(overrides: Partial<OsPayload> = {}): OsPayload {
  return {
    device_id: 'dev-1',
    job_id: 'job-1',
    os_distro: 'ubuntu',
    os_version: '22.04',
    os_codename: 'jammy',
    os_variant: 'vanilla',
    disk_layouts: [],
    hostname: 'host-a',
    pubkeys: [],
    user_data: null,
    boot_device: 'pxe',
    os_layers: [{ layer: 'base', sha256: SHA, compression: 'zstd', stack_position: 0 }],
    password_hash: null,
    server_token: { deployment_os_token: 'test-os-token', endpoint: 'https://hub.example/phone-home' },
    ...overrides,
  };
}

function deployStorage(overrides: Partial<PreparedStorage> = {}): PreparedStorage {
  return {
    arch: 'amd64',
    uefi: true,
    grub_disks: [],
    fstab: '',
    crypttab: '',
    encrypted_volumes: [],
    preserved_encrypted_volumes: [],
    target_path: '/target',
    ...overrides,
  };
}

function deployCallInput(calls: readonly DispatchCall[]): unknown {
  return calls.find((c) => c.operation === 'deploy.deployOS')?.input;
}

describe('resolved layout integer size through prepareStorage', () => {
  it('rejects a fractional size_bytes after resolveDisks and before UEFI detection', async () => {
    const calls: DispatchCall[] = [];
    const dispatch = looseDispatch(
      {
        'storage.detectExistingVolumeGroups': { volume_group_names: [] },
        'storage.detectExistingRaidArrays': { md_device_names: [] },
        'storage.resolveDisks': { layouts: [{ mountpoint: '/', size_bytes: 1.5, disks: ['sda'], wipe: true }] },
      },
      calls,
    );
    const result = await captureAsyncError(() =>
      service(dispatch).prepareStorage({ deviceId: 'dev-1', diskLayouts: [{ mountpoint: '/', disks: ['sda'] }] }),
    );
    const issues = JSON.stringify(
      [
        {
          code: 'invalid_type',
          expected: 'integer',
          received: 'float',
          message: 'Expected integer, received float',
          path: [0, 'size_bytes'],
        },
      ],
      null,
      2,
    );
    expect(result).toEqual({
      type: 'DeployOrchestrationError',
      name: 'DeployOrchestrationError',
      message: `Storage preparation failed: storage.resolveDisks returned malformed layouts: ${issues}`,
    });
    expect(calls.map((c) => c.operation)).toEqual([
      'storage.detectExistingVolumeGroups',
      'storage.detectExistingRaidArrays',
      'storage.resolveDisks',
    ]);
  });
});

describe('RoCE DOCA lookup fallback through deployOs', () => {
  const deployResponse = { 'deploy.deployOS': { status: 'ok' } };

  it('propagates a TypeError from the DOCA lookup as a deploy failure', async () => {
    const calls: DispatchCall[] = [];
    let archReads = 0;
    const storage = deployStorage();
    Object.defineProperty(storage, 'arch', {
      enumerable: true,
      value: {
        toString: (): string => {
          archReads += 1;
          if (archReads === 1) throw new TypeError('arch is not a string');
          return 'amd64';
        },
      },
    });
    const result = await captureAsyncError(() =>
      service(looseDispatch(deployResponse, calls)).deployOs({
        deviceId: 'dev-1',
        osPayload: deployPayload(),
        storage,
        deviceNetplan: 'network: {}',
        deviceNetworkType: 'roce',
      }),
    );
    expect(result).toEqual({
      type: 'DeployOrchestrationError',
      name: 'DeployOrchestrationError',
      message: 'OS deployment failed: arch is not a string',
    });
    expect(archReads).toBe(1);
    expect(calls).toEqual([]);
  });

  it.each([
    ['unmapped arch', {}, { arch: 'ppc64' }],
    ['distro without a DOCA repo', { os_distro: 'debian', os_version: '12' }, {}],
  ])('downgrades a plain Error to roce disabled for %s', async (_name, payloadOverrides, storageOverrides) => {
    const calls: DispatchCall[] = [];
    const response = await service(looseDispatch(deployResponse, calls)).deployOs({
      deviceId: 'dev-1',
      osPayload: deployPayload(payloadOverrides),
      storage: deployStorage(storageOverrides),
      deviceNetplan: 'network: {}',
      deviceNetworkType: 'roce',
    });
    expect(response).toEqual({ status: 'ok' });
    expect(calls.map((c) => c.operation)).toEqual(['deploy.deployOS']);
    expect(deployCallInput(calls)).toMatchObject({ roce_iommu: true, roce: { enabled: false, doca_repo_url: '' } });
  });
});

describe('empty pubkeys through deployOs', () => {
  it.each([
    ['empty string', ''],
    ['null', null],
    ['empty list', []],
  ])('dispatches no ssh keys for %s pubkeys', async (_name, pubkeys) => {
    const calls: DispatchCall[] = [];
    const response = await service(looseDispatch({ 'deploy.deployOS': { status: 'ok' } }, calls)).deployOs({
      deviceId: 'dev-1',
      osPayload: deployPayload({ pubkeys }),
      storage: deployStorage(),
      deviceNetplan: 'network: {}',
    });
    expect(response).toEqual({ status: 'ok' });
    expect(deployCallInput(calls)).toMatchObject({ cloud_init_vars: { ssh_pubkeys: [] } });
  });

  it('rejects a string of only whitespace characters as all-empty keys', async () => {
    const calls: DispatchCall[] = [];
    const result = await captureAsyncError(() =>
      service(looseDispatch({ 'deploy.deployOS': { status: 'ok' } }, calls)).deployOs({
        deviceId: 'dev-1',
        osPayload: deployPayload({ pubkeys: ' ' }),
        storage: deployStorage(),
        deviceNetplan: 'network: {}',
      }),
    );
    expect(result).toEqual({
      type: 'NonRetryableSagaError',
      name: 'NonRetryableSagaError',
      message: 'All supplied SSH public keys are empty after normalization',
    });
    expect(calls).toEqual([]);
  });
});
