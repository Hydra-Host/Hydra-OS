import { Badge } from '@repo/ui/components/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@repo/ui/components/tooltip';
import { cn } from '@repo/ui/utils';
import { formatShortDateTime } from '@repo/utils';
import { Wrench } from 'lucide-react';
import type { ReactNode } from 'react';

export interface AdminMaintenanceWindow {
  scope: 'device' | 'zone';
  reason: string;
  message: string;
  expectedEndAt: string | null;
}

export interface TenantMaintenanceNotice {
  scope: 'device' | 'zone';
  message: string;
  expectedEndAt: string | null;
}

type MaintenanceBadgeProps = { variant?: 'icon' | 'label'; className?: string } & (
  | { audience: 'admin'; window: AdminMaintenanceWindow | null | undefined }
  | { audience: 'tenant'; window: TenantMaintenanceNotice | null | undefined }
);

const AMBER = 'bg-amber-500/15 text-amber-300 border-amber-500/30';

function endLine(expectedEndAt: string | null): ReactNode {
  return expectedEndAt ? <p>Expected end: {formatShortDateTime(expectedEndAt)}</p> : null;
}

function AdminTooltip({ window }: { window: AdminMaintenanceWindow }) {
  const place = window.scope === 'device' ? 'This server' : 'Its data center';
  return (
    <div className="space-y-1.5">
      <p className="font-semibold">Maintenance window open</p>
      <p>{place} is in a maintenance window. Status is unchanged while it is open.</p>
      <p>
        <span className="text-muted-foreground">Reason:</span> {window.reason}
      </p>
      <p>
        <span className="text-muted-foreground">Customer message:</span> {window.message}
      </p>
      {endLine(window.expectedEndAt)}
    </div>
  );
}

function TenantTooltip({ notice }: { notice: TenantMaintenanceNotice }) {
  return (
    <div className="space-y-1.5">
      <p className="font-semibold">Under maintenance</p>
      <p>{notice.message}</p>
      {endLine(notice.expectedEndAt)}
    </div>
  );
}

/** Overlay for an open maintenance window. Lifecycle status is shown separately and is not changed by this badge. */
export function MaintenanceBadge(props: MaintenanceBadgeProps) {
  const { variant = 'icon', className } = props;
  if (!props.window) return null;

  const badge =
    variant === 'icon' ? (
      <Badge variant="outline" aria-label="Maintenance" className={cn('px-1.5', AMBER, className)}>
        <Wrench className="size-3" />
      </Badge>
    ) : (
      <Badge variant="outline" className={cn('gap-1', AMBER, className)}>
        <Wrench className="size-3" />
        Maintenance
      </Badge>
    );

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-default">{badge}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        {props.audience === 'admin' ? <AdminTooltip window={props.window} /> : <TenantTooltip notice={props.window} />}
      </TooltipContent>
    </Tooltip>
  );
}
