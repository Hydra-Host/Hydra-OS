import { ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';

import { NAV_VIEW_LABELS } from '~/lib/nav-view';

export function OperatorViewBanner(): ReactNode {
  return (
    <div
      role="group"
      aria-label={`${NAV_VIEW_LABELS.operator} view`}
      data-operator-view-banner
      className="flex items-center gap-2"
    >
      <span className="border-operator bg-operator/10 text-operator-text inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-[10px] leading-none font-bold tracking-wider uppercase">
        <ShieldCheck aria-hidden="true" className="size-3" />
        {NAV_VIEW_LABELS.operator}
      </span>
      <span className="text-sidebar-foreground font-mono text-[10px]">staff view</span>
    </div>
  );
}
