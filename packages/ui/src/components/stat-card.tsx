import { ArrowRight } from 'lucide-react';
import type { ReactNode } from 'react';

import { Card, CardContent } from './card';
import { Skeleton } from './skeleton';

interface StatCardProps {
  icon: ReactNode;
  label: string;
  count: number | null;
  isLoading?: boolean;
  /** Small caption above the count, e.g. the time window it covers. */
  eyebrow?: string;
  /** Makes the whole card a button that leads to the matching list. */
  onClick?: () => void;
}

/** Count of one kind of record, as a tile on an overview page. */
export function StatCard({ icon, label, count, isLoading = false, eyebrow, onClick }: StatCardProps) {
  const body = (
    <Card className="group-hover/stat:border-accent h-full transition-colors">
      <CardContent className="flex flex-1 items-center gap-4">
        <div className="bg-accent/15 text-accent flex h-10 w-10 shrink-0 items-center justify-center rounded-md">
          {icon}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {eyebrow ? <small className="text-text-label font-mono text-[10px] tracking-widest">{eyebrow}</small> : null}
          {isLoading ? (
            <Skeleton className="h-7 w-16" />
          ) : (
            <strong className="text-text-primary font-mono text-2xl">{count?.toLocaleString() ?? '—'}</strong>
          )}
          <span className="text-text-muted text-sm">{label}</span>
        </div>
        {onClick ? (
          <ArrowRight size={18} className="text-text-dim group-hover/stat:text-accent transition-colors" />
        ) : null}
      </CardContent>
    </Card>
  );

  if (!onClick) return body;
  return (
    <button
      type="button"
      onClick={onClick}
      className="group/stat focus-visible:ring-accent h-full cursor-pointer rounded-lg text-left focus-visible:ring-2 focus-visible:outline-none"
    >
      {body}
    </button>
  );
}
