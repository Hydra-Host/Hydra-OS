import type { ReactNode } from 'react';

import { cn } from './utils';

/** Large monospace figure with a small caption, right-aligned for page headers. */
export function Metric({ value, label, className }: { value: ReactNode; label: string; className?: string }) {
  return (
    <div className={cn('flex flex-col items-end leading-tight', className)}>
      <strong className="text-text-primary font-mono text-2xl">{value}</strong>
      <span className="text-text-label font-mono text-[10px] tracking-widest">{label}</span>
    </div>
  );
}
