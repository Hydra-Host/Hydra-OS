// Pins discovery path and filename handling: the arch and flavor checks, traversal attempts, and the basename/join result.
// Runs the real DiscoveryModule over Fastify against a temp tree, spying on getFileSize to read the resolved path.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { DiscoveryFileService } from '../discovery-file.service.js';
import { ARCH_SEGMENT_RE, resetDiscoveryFileConfig } from '../discovery.config.js';
import { DiscoveryModule } from '../discovery.module.js';
import { resetPersistentStorageConfig, resetStorageConfig } from '../storage.config.js';

const INVALID_ARCH = { error: 'Invalid architecture. Supported: amd64, arm64' };
const INVALID_FLAVOR = { error: 'Invalid flavor. Supported: light, full' };
const NOT_FOUND = { error: 'File not found' };

describe('ARCH_SEGMENT_RE', () => {
  it.each(['amd64', 'arm64', 'riscv64', 'x86_64', 'arm-v8', 'AMD64'])('accepts %j', (arch) => {
    expect(ARCH_SEGMENT_RE.test(arch)).toBe(true);
  });

  it.each([
    '',
    '.',
    '..',
    '%2e%2e',
    'amd64/..',
    '../amd64',
    '/amd64',
    'amd64\\..',
    'amd64\0',
    ' amd64',
    'amd64\n',
    'amd64.',
  ])('rejects %j', (arch) => {
    expect(ARCH_SEGMENT_RE.test(arch)).toBe(false);
  });
});

describe('discovery path handling (e2e)', () => {
  let app: NestFastifyApplication;
  let root: string;
  let discoveryDir: string;
  let getFileSize: MockInstance<DiscoveryFileService['getFileSize']>;
  const fullKernel = Buffer.from('full-kernel');
  const lightKernel = Buffer.from('light-kernel');

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'discovery-paths-'));
    const storage = join(root, 'storage');
    discoveryDir = join(storage, 'brokkr-live');
    process.env.PERSISTENT_STORAGE_PATH = storage;
    process.env.DISCOVERY_FLAVORS = 'light,full';
    resetPersistentStorageConfig();
    resetStorageConfig();
    resetDiscoveryFileConfig();

    await mkdir(join(discoveryDir, 'full', 'amd64'), { recursive: true });
    await mkdir(join(discoveryDir, 'light', 'amd64'), { recursive: true });
    await writeFile(join(discoveryDir, 'full', 'amd64', 'vmlinuz'), fullKernel);
    await writeFile(join(discoveryDir, 'full', 'amd64', 'passwd'), Buffer.from('not-etc-passwd'));
    await writeFile(join(discoveryDir, 'light', 'amd64', 'vmlinuz'), lightKernel);
    await writeFile(join(discoveryDir, 'full', 'secret.txt'), Buffer.from('flavor-dir'));
    await writeFile(join(storage, 'secret.txt'), Buffer.from('storage-dir'));
    await writeFile(join(root, 'secret.txt'), Buffer.from('outside'));

    const moduleRef = await Test.createTestingModule({ imports: [DiscoveryModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.PERSISTENT_STORAGE_PATH;
    delete process.env.DISCOVERY_FLAVORS;
    resetPersistentStorageConfig();
    resetStorageConfig();
    resetDiscoveryFileConfig();
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    getFileSize = vi.spyOn(DiscoveryFileService.prototype, 'getFileSize');
  });

  afterEach(() => {
    getFileSize.mockRestore();
  });

  async function get(url: string): Promise<{ status: number; body: string; raw: Buffer; disposition: unknown }> {
    const res = await app.inject({ method: 'GET', url });
    return {
      status: res.statusCode,
      body: res.body,
      raw: res.rawPayload,
      disposition: res.headers['content-disposition'],
    };
  }

  describe('served files', () => {
    it('serves a flavored file from <dir>/<flavor>/<arch>/<name>', async () => {
      const res = await get('/api/discovery/light/amd64/vmlinuz');
      expect(res.status).toBe(200);
      expect(res.raw.equals(lightKernel)).toBe(true);
      expect(res.disposition).toBe('attachment; filename=vmlinuz');
      expect(getFileSize).toHaveBeenCalledWith(join(discoveryDir, 'light', 'amd64', 'vmlinuz'));
    });

    it('serves the full flavor on the two-segment route', async () => {
      const res = await get('/api/discovery/amd64/vmlinuz');
      expect(res.status).toBe(200);
      expect(res.raw.equals(fullKernel)).toBe(true);
      expect(getFileSize).toHaveBeenCalledWith(join(discoveryDir, 'full', 'amd64', 'vmlinuz'));
    });

    it('serves the full flavor on the query route', async () => {
      const res = await get('/api/discovery?arch=amd64&filename=vmlinuz');
      expect(res.status).toBe(200);
      expect(res.raw.equals(fullKernel)).toBe(true);
      expect(getFileSize).toHaveBeenCalledWith(join(discoveryDir, 'full', 'amd64', 'vmlinuz'));
    });
  });

  describe('filename is reduced to its basename', () => {
    it.each([
      ['an encoded parent prefix on the path route', '/api/discovery/full/amd64/%2e%2e%2fvmlinuz'],
      ['an encoded deep traversal on the path route', '/api/discovery/full/amd64/..%2F..%2F..%2Fvmlinuz'],
      ['a parent prefix on the query route', '/api/discovery?arch=amd64&filename=../vmlinuz'],
      ['a nested path on the query route', '/api/discovery?arch=amd64&filename=a/b/vmlinuz'],
    ])('serves the arch-dir file for %s', async (_label, url) => {
      const res = await get(url);
      expect(res.status).toBe(200);
      expect(res.raw.equals(fullKernel)).toBe(true);
      expect(res.disposition).toBe('attachment; filename=vmlinuz');
      expect(getFileSize).toHaveBeenCalledWith(join(discoveryDir, 'full', 'amd64', 'vmlinuz'));
    });

    it('maps an absolute filename onto the arch dir', async () => {
      const res = await get('/api/discovery?arch=amd64&filename=/etc/passwd');
      expect(res.status).toBe(200);
      expect(res.body).toBe('not-etc-passwd');
      expect(res.disposition).toBe('attachment; filename=passwd');
      expect(getFileSize).toHaveBeenCalledWith(join(discoveryDir, 'full', 'amd64', 'passwd'));
    });

    it.each([
      ['a parent traversal to the flavor dir', '/api/discovery?arch=amd64&filename=../secret.txt'],
      ['a deep traversal out of the tree', '/api/discovery?arch=amd64&filename=../../../../secret.txt'],
      ['an encoded traversal on the path route', '/api/discovery/full/amd64/%2e%2e%2f%2e%2e%2fsecret.txt'],
    ])('never reaches a file outside the arch dir through %s', async (_label, url) => {
      const res = await get(url);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual(NOT_FOUND);
      expect(getFileSize).not.toHaveBeenCalled();
    });

    it('never reaches an existing file through its absolute path', async () => {
      const res = await get(`/api/discovery?arch=amd64&filename=${encodeURIComponent(join(root, 'secret.txt'))}`);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual(NOT_FOUND);
      expect(getFileSize).not.toHaveBeenCalled();
    });

    it.each([
      ['..', ['full']],
      ['.', ['full', 'amd64']],
    ])('pins the known bare-dot weakness: a bare %j filename resolves to a directory', async (filename, segments) => {
      getFileSize.mockResolvedValueOnce(null);
      const res = await get(`/api/discovery?arch=amd64&filename=${filename}`);
      expect(getFileSize).toHaveBeenCalledWith(join(discoveryDir, ...segments));
      expect(res.status).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ error: 'Unable to determine file size' });
    });

    it.each([
      ['backslash separators', '..%5C..%5Csecret.txt'],
      ['a still-encoded traversal', '%252e%252e%252fsecret.txt'],
      ['a trailing NUL', 'vmlinuz%00'],
      ['an embedded NUL', 'vmlinuz%00.png'],
    ])('treats %s as a literal missing name', async (_label, filename) => {
      const res = await get(`/api/discovery?arch=amd64&filename=${filename}`);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual(NOT_FOUND);
      expect(getFileSize).not.toHaveBeenCalled();
    });
  });

  describe('rejected arch segments', () => {
    it.each([
      ['an unknown arch on the flavor route', '/api/discovery/full/mips/vmlinuz'],
      ['an unknown arch on the two-segment route', '/api/discovery/mips/vmlinuz'],
      ['a parent arch on the query route', '/api/discovery?arch=..&filename=vmlinuz'],
      ['a traversal arch on the query route', '/api/discovery?arch=amd64/..&filename=vmlinuz'],
      ['an absolute arch on the query route', '/api/discovery?arch=/etc&filename=passwd'],
      ['a backslash arch on the query route', '/api/discovery?arch=amd64%5C..&filename=vmlinuz'],
      ['a NUL arch on the query route', '/api/discovery?arch=amd64%00&filename=vmlinuz'],
      ['a differently cased arch', '/api/discovery?arch=AMD64&filename=vmlinuz'],
      ['an empty arch', '/api/discovery?arch=&filename=vmlinuz'],
    ])('returns 400 for %s', async (_label, url) => {
      const res = await get(url);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual(INVALID_ARCH);
      expect(getFileSize).not.toHaveBeenCalled();
    });
  });

  describe('rejected flavors', () => {
    it.each([
      ['an unknown flavor', '/api/discovery/medium/amd64/vmlinuz'],
      ['a differently cased flavor', '/api/discovery/Full/amd64/vmlinuz'],
      ['an unknown flavor with an unknown arch', '/api/discovery/medium/mips/vmlinuz'],
    ])('returns 400 for %s', async (_label, url) => {
      const res = await get(url);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual(INVALID_FLAVOR);
      expect(getFileSize).not.toHaveBeenCalled();
    });
  });

  describe('encoded dot segments', () => {
    it.each([
      ['an arch on the two-segment route', '/api/discovery/%2e%2e/vmlinuz'],
      ['an arch on the flavor route', '/api/discovery/full/%2e%2e/vmlinuz'],
      ['a flavor', '/api/discovery/%2e%2e/amd64/vmlinuz'],
    ])('never route %s to the controller', async (_label, url) => {
      const res = await get(url);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).not.toEqual(NOT_FOUND);
      expect(getFileSize).not.toHaveBeenCalled();
    });
  });

  describe('unknown files', () => {
    it.each([
      ['a missing file of a known flavor', '/api/discovery/light/amd64/initrd.img'],
      ['a missing arch dir of a supported arch', '/api/discovery/full/arm64/vmlinuz'],
      ['a missing file on the query route', '/api/discovery?arch=amd64&filename=missing.bin'],
    ])('returns 404 for %s', async (_label, url) => {
      const res = await get(url);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual(NOT_FOUND);
      expect(getFileSize).not.toHaveBeenCalled();
    });
  });
});
