import type { ReactNode } from 'react';

import { cn } from './utils';

export function EmptyState({
  icon,
  title,
  hint,
  action,
  className,
}: {
  icon: ReactNode;
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('text-text-dim flex flex-col items-center gap-2 py-10 text-center', className)}>
      {icon}
      <strong className="text-text-primary text-sm">{title}</strong>
      {hint ? <span className="text-sm">{hint}</span> : null}
      {action}
    </div>
  );
}
