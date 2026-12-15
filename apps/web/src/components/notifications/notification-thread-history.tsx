import { DropdownMenuItem } from '@repo/ui/components/dropdown-menu';
import { formatDistanceToNow } from 'date-fns';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';

import { NotificationSeverityBadge } from '~/components/notifications/notification-severity-badge';
import { tsr } from '~/lib/api';
import { notificationKeys } from '~/lib/notifications';

export function NotificationThreadHistory({
  notificationId,
  earlierCount,
  inMenu = false,
}: {
  notificationId: string;
  earlierCount: number;
  inMenu?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const threadQuery = tsr.listNotificationThread.useQuery({
    queryKey: notificationKeys.thread(notificationId),
    queryData: { params: { id: notificationId } },
    enabled: expanded,
  });
  const items = threadQuery.data?.status === 200 ? threadQuery.data.body : [];
  const label = `${earlierCount} earlier ${earlierCount === 1 ? 'update' : 'updates'}`;
  const chevron = expanded ? (
    <ChevronDown className="h-3 w-3 shrink-0" />
  ) : (
    <ChevronRight className="h-3 w-3 shrink-0" />
  );

  return (
    <div className={inMenu ? 'px-2 pb-1.5' : 'mt-1'}>
      {inMenu ? (
        <DropdownMenuItem
          closeOnClick={false}
          aria-expanded={expanded}
          className="text-muted-foreground hover:text-text-primary h-auto gap-1 px-1 py-0.5 text-[11px] font-normal"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {chevron}
          <span>{label}</span>
        </DropdownMenuItem>
      ) : (
        <button
          type="button"
          aria-expanded={expanded}
          className="text-muted-foreground hover:text-text-primary inline-flex items-center gap-1 py-0.5 text-xs font-normal"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((prev) => !prev);
          }}
        >
          {chevron}
          <span>{label}</span>
        </button>
      )}
      {expanded ? (
        <div className="border-border mt-1 ml-2 flex flex-col gap-1.5 border-l pl-2.5">
          {threadQuery.isPending ? (
            <span className="text-muted-foreground text-[11px]">Loading earlier updates…</span>
          ) : (
            items.map((earlier) => (
              <div key={earlier.id} className="flex min-w-0 flex-col gap-0.5">
                <div className="min-w-0 leading-4 break-words whitespace-normal">
                  <span className="text-text-primary text-[11px] font-medium">{earlier.title}</span>
                  {earlier.severity ? (
                    <>
                      {' '}
                      <NotificationSeverityBadge severity={earlier.severity} />
                    </>
                  ) : null}
                </div>
                <span className="text-muted-foreground text-[11px] break-words whitespace-normal">{earlier.body}</span>
                <span className="text-muted-foreground text-[10px]">
                  {formatDistanceToNow(new Date(earlier.createdAt), { addSuffix: true })}
                </span>
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
