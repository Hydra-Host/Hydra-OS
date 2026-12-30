import { isForbiddenError } from '@repo/domain-ui/hooks/api-errors';

export function devicesEmptyMessage(error: unknown): string {
  return isForbiddenError(error)
    ? 'Viewing device metrics requires the device:read permission.'
    : 'No devices are available for monitoring.';
}
