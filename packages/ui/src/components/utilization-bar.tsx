import * as React from 'react';

import { cn } from './utils';

const WARNING_PERCENT = 75;
const CRITICAL_PERCENT = 90;

function indicatorColor(percent: number): string {
  if (percent >= CRITICAL_PERCENT) return 'bg-status-offline';
  if (percent >= WARNING_PERCENT) return 'bg-status-warning';
  return 'bg-status-online';
}

interface UtilizationBarProps {
  /** Share in use, 0-100; null renders the em dash. */
  percent: number | null;
  /** Text after the bar; defaults to the percentage. */
  label?: React.ReactNode;
  className?: string;
}

function UtilizationBar({ percent, label, className }: UtilizationBarProps) {
  if (percent === null) return <span className="text-text-muted">—</span>;
  const clamped = Math.min(Math.max(percent, 0), 100);
  return (
    <div className={cn('flex max-w-full min-w-32 items-center gap-2', className)}>
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
        aria-label="Utilization"
        className="bg-border h-1.5 flex-1 overflow-hidden rounded-full"
      >
        <div className={cn('h-full rounded-full', indicatorColor(clamped))} style={{ width: `${clamped}%` }} />
      </div>
      <span className="text-text-muted shrink-0 font-mono text-xs tabular-nums">{label ?? `${clamped}%`}</span>
    </div>
  );
}

export { UtilizationBar };
