import { formatShortDateTime } from '@repo/utils';

export function formatProvisionInstant(at: string): string {
  return formatShortDateTime(at);
}

/** Full timestamp with its time zone, for a hover title next to the short form. */
export function formatProvisionTitle(at: string): string {
  return new Date(at).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
}
