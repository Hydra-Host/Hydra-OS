import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3ObjectStore } from '@repo/utils/s3-object-store';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';

@Injectable()
export class DiscoveryS3UploadService {
  private store: S3ObjectStore | null = null;
  private bucket: string;

  constructor(
    private readonly configService: ConfigService,
    @Logger(DiscoveryS3UploadService.name) private readonly logger: LoggerService,
  ) {
    this.bucket = this.configService.get('S3_BUCKET') || 'brokkr-device-data-dev';
  }

  static runTimestamp(date: Date = new Date()): string {
    const pad = (n: number) => n.toString().padStart(2, '0');
    const y = date.getUTCFullYear();
    const m = pad(date.getUTCMonth() + 1);
    const d = pad(date.getUTCDate());
    const h = pad(date.getUTCHours());
    const mi = pad(date.getUTCMinutes());
    return `${y}${m}${d}-${h}${mi}`;
  }

  static prefixFor(deviceId: string | number, timestamp: string): string {
    return `${deviceId}/${timestamp}/`;
  }

  static collectorKey(deviceId: string | number, timestamp: string, collectorName: string): string {
    return `${DiscoveryS3UploadService.prefixFor(deviceId, timestamp)}${collectorName}.json`;
  }

  async uploadCollectorPayload(
    deviceId: string | number,
    timestamp: string,
    collectorName: string,
    raw: unknown,
  ): Promise<boolean> {
    const store = this.getStore();
    if (!store) return false;

    const key = DiscoveryS3UploadService.collectorKey(deviceId, timestamp, collectorName);

    try {
      const body = typeof raw === 'string' ? raw : JSON.stringify(raw);
      await store.putObject(key, body, 'application/json');
      this.logger.debug?.(`Uploaded collector ${collectorName} to S3: ${key} (${body.length} B)`);
      return true;
    } catch (error) {
      this.logger.error(`S3 upload failed for ${key}: ${getErrorMessage(error)}`);
      return false;
    }
  }

  private getStore(): S3ObjectStore | null {
    if (this.store) return this.store;

    const endpoint = this.configService.get('S3_ENDPOINT_URL');
    const accessKeyId = this.configService.get('S3_ACCESS_KEY_ID');
    const secretAccessKey = this.configService.get('S3_SECRET_ACCESS_KEY');

    if (!endpoint || !accessKeyId || !secretAccessKey) {
      this.logger.warn('S3 credentials not configured, upload disabled');
      return null;
    }

    this.store = new S3ObjectStore({ endpoint, bucket: this.bucket, accessKeyId, secretAccessKey });

    return this.store;
  }
}
