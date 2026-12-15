import type { HydraConnectStatus } from '../api-schemas';
import { relativeTime } from './relative-time';

type Tone = 'on' | 'pending' | 'off';

const DOT: Record<Tone, string> = {
  on: 'bg-status-online',
  pending: 'bg-status-warning',
  off: 'bg-text-muted',
};

export function connectionSummary(
  status: HydraConnectStatus,
  now: number = Date.now(),
): { tone: Tone; parts: string[] } {
  if (!status.enabled) return { tone: 'off', parts: ['Off on this hub'] };
  if (!status.registered) return { tone: 'pending', parts: ['Not connected yet'] };
  const parts = ['Connected'];
  if (status.lastHeartbeatAt) parts.push(`last seen ${relativeTime(status.lastHeartbeatAt, now)}`);
  if (status.lastEventSentAt) parts.push(`last event sent ${relativeTime(status.lastEventSentAt, now)}`);
  return { tone: 'on', parts };
}

export function ConnectionLine({ status }: { status: HydraConnectStatus }) {
  const { tone, parts } = connectionSummary(status);
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground flex items-center gap-2 text-sm" data-testid="hydra-connect-connection">
        <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${DOT[tone]}`} aria-hidden />
        <span>{parts.join(' · ')}</span>
      </p>
      <p className="text-muted-foreground font-mono text-xs break-all">
        {status.url}
        {status.instanceId && ` · ${status.instanceId}`}
      </p>
      {status.updateNotice && (
        <p className="text-muted-foreground text-xs">
          Hydra OS {status.updateNotice.version} is available.{' '}
          <a
            className="hover:text-foreground underline"
            href={status.updateNotice.url}
            target="_blank"
            rel="noreferrer"
          >
            Release notes
          </a>
        </p>
      )}
    </div>
  );
}
