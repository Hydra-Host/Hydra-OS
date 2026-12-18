import { createHash } from 'node:crypto';

export function hashCloudInitContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
