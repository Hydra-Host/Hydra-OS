import * as React from 'react';

import { ChipsAsText } from './link-chip';
import { Separator } from './separator';

/** Titled block for a detail sheet or summary card: rule, icon + uppercase label, then rows. */
export function DetailSection({
  icon: Icon,
  title,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <Separator className="bg-border-dim" />
      <div>
        <div className="mb-1 flex items-center gap-2">
          <Icon className="text-text-muted h-3.5 w-3.5" />
          <h4 className="text-text-muted text-xs font-medium tracking-wider uppercase">{title}</h4>
        </div>
        <div>{children}</div>
      </div>
    </>
  );
}

/** Chips in the value render as linked text. Shading counts siblings and bleeds 8px past each side:
 * keep each group of rows in its own element, in a host with `px-2` or more. */
export function SummaryRow({
  label,
  children,
  nullFallback = '—',
}: {
  label: string;
  children: React.ReactNode;
  nullFallback?: string;
}) {
  const empty = children == null || children === '';
  return (
    <div className="odd:bg-foreground/4 -mx-2 flex items-center justify-between gap-2 rounded-sm px-2 py-1.5">
      <span role="term" className="text-text-muted text-sm">
        {label}
      </span>
      <span role="definition" className="min-w-0 text-sm font-medium break-words">
        {empty ? <span className="text-text-muted">{nullFallback}</span> : <ChipsAsText>{children}</ChipsAsText>}
      </span>
    </div>
  );
}
