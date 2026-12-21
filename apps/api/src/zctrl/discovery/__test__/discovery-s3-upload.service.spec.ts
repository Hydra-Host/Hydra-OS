// Proves what the discovery upload service hands to the object store, and what it logs and returns.
import { S3ObjectStore } from '@repo/utils/s3-object-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscoveryS3UploadService } from '../discovery-s3-upload.service';

vi.mock('@repo/utils/s3-object-store');

const CONFIGURED = {
  S3_ENDPOINT_URL: 'https://acct.r2.cloudflarestorage.com',
  S3_ACCESS_KEY_ID: 'access',
  S3_SECRET_ACCESS_KEY: 'secret',
};

describe('DiscoveryS3UploadService', () => {
  const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() };

  const serviceWith = (config: Record<string, string | undefined>): DiscoveryS3UploadService =>
    new DiscoveryS3UploadService({ get: (name: string) => config[name] } as never, logger as never);

  const putObject = () => vi.mocked(vi.mocked(S3ObjectStore).mock.instances[0].putObject);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names a run by its UTC minute', () => {
    expect(DiscoveryS3UploadService.runTimestamp(new Date(Date.UTC(2026, 0, 9, 5, 7, 59)))).toBe('20260109-0507');
  });

  it('keys a collector under the device and the run', () => {
    expect(DiscoveryS3UploadService.prefixFor(12, '20261209-1001')).toBe('12/20261209-1001/');
    expect(DiscoveryS3UploadService.collectorKey('dev-1', '20261209-1001', 'lshw')).toBe(
      'dev-1/20261209-1001/lshw.json',
    );
  });

  it.each(['S3_ENDPOINT_URL', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])(
    'uploads nothing and warns when %s is not set',
    async (name) => {
      const service = serviceWith({ ...CONFIGURED, [name]: '' });

      await expect(service.uploadCollectorPayload('dev-1', '20261209-1001', 'lshw', { a: 1 })).resolves.toBe(false);
      expect(S3ObjectStore).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('S3 credentials not configured, upload disabled');
    },
  );

  it('opens one store for the configured bucket and keeps it', async () => {
    const service = serviceWith({ ...CONFIGURED, S3_BUCKET: 'archive' });

    await service.uploadCollectorPayload('dev-1', '20261209-1001', 'lshw', { a: 1 });
    await service.uploadCollectorPayload('dev-1', '20261209-1001', 'dmidecode', { b: 2 });

    expect(S3ObjectStore).toHaveBeenCalledTimes(1);
    expect(S3ObjectStore).toHaveBeenCalledWith({
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'archive',
      accessKeyId: 'access',
      secretAccessKey: 'secret',
    });
    expect(putObject()).toHaveBeenCalledTimes(2);
  });

  it('falls back to the dev bucket when none is configured', async () => {
    await serviceWith(CONFIGURED).uploadCollectorPayload('dev-1', '20261209-1001', 'lshw', { a: 1 });

    expect(S3ObjectStore).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'brokkr-device-data-dev' }));
  });

  it('stores a payload as JSON under the collector key', async () => {
    const service = serviceWith(CONFIGURED);

    await expect(service.uploadCollectorPayload('dev-1', '20261209-1001', 'lshw', { a: 'é' })).resolves.toBe(true);
    expect(putObject()).toHaveBeenCalledWith('dev-1/20261209-1001/lshw.json', '{"a":"é"}', 'application/json');
    expect(logger.debug).toHaveBeenCalledWith('Uploaded collector lshw to S3: dev-1/20261209-1001/lshw.json (9 B)');
  });

  it('stores a string payload as it is', async () => {
    const service = serviceWith(CONFIGURED);

    await service.uploadCollectorPayload(12, '20261209-1001', 'dmidecode', 'raw text\n');

    expect(putObject()).toHaveBeenCalledWith('12/20261209-1001/dmidecode.json', 'raw text\n', 'application/json');
  });

  it('logs a failed upload and reports it', async () => {
    const service = serviceWith(CONFIGURED);
    await service.uploadCollectorPayload('dev-1', '20261209-1001', 'lshw', {});
    putObject().mockRejectedValueOnce(new Error('The specified bucket does not exist.'));

    await expect(service.uploadCollectorPayload('dev-1', '20261209-1001', 'ip_a', [])).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'S3 upload failed for dev-1/20261209-1001/ip_a.json: The specified bucket does not exist.',
    );
  });
});
