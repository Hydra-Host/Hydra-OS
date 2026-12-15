import type { NotificationDetail } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { safeInternalPath } from '@repo/ui/lib/nav';
import { Link } from '@tanstack/react-router';
import { formatDistanceToNow } from 'date-fns';

type BodyVariant = 'column' | 'inline' | 'menu';
type ActionVariant = 'column' | 'inline';

function messageClass(variant: BodyVariant): string {
  switch (variant) {
    case 'column':
      return 'text-muted-foreground text-sm [overflow-wrap:anywhere] whitespace-normal';
    case 'inline':
      return 'text-muted-foreground text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-normal';
    case 'menu':
      return 'text-muted-foreground text-xs break-words whitespace-normal';
  }
}

function detailsListClass(variant: BodyVariant): string {
  switch (variant) {
    case 'column':
      return 'text-muted-foreground flex flex-wrap gap-x-4 gap-y-0.5 text-xs';
    case 'inline':
      return 'text-muted-foreground flex flex-col gap-0.5 text-xs sm:flex-row sm:flex-wrap sm:gap-x-4 sm:gap-y-0.5';
    case 'menu':
      return 'mt-0.5 flex flex-col gap-0.5 text-[11px]';
  }
}

function detailItemClass(variant: BodyVariant): string {
  switch (variant) {
    case 'column':
      return 'inline-flex min-w-0 gap-1';
    case 'inline':
      return 'flex min-w-0 gap-1.5';
    case 'menu':
      return 'flex min-w-0 gap-1';
  }
}

function detailLabelClass(variant: BodyVariant): string {
  switch (variant) {
    case 'menu':
      return 'text-muted-foreground shrink-0';
    case 'column':
    case 'inline':
      return 'shrink-0 font-medium';
  }
}

function detailValueClass(variant: BodyVariant): string {
  switch (variant) {
    case 'menu':
      return 'text-text-primary font-mono [overflow-wrap:anywhere] whitespace-normal';
    case 'column':
    case 'inline':
      return 'text-text-primary min-w-0 font-mono [overflow-wrap:anywhere] whitespace-normal';
  }
}

export function NotificationMessage({ body, variant }: { body: string; variant: BodyVariant }) {
  const className = messageClass(variant);
  if (variant === 'inline') {
    return <p className={className}>{body}</p>;
  }
  return <span className={className}>{body}</span>;
}

export function NotificationDetailsList({
  details,
  variant,
}: {
  details: NotificationDetail[] | null | undefined;
  variant: BodyVariant;
}) {
  if (!details || details.length === 0) return null;
  return (
    <dl className={detailsListClass(variant)}>
      {details.map((detail, index) => (
        <div key={`${detail.label}-${index}`} className={detailItemClass(variant)}>
          <dt className={detailLabelClass(variant)}>{detail.label}:</dt>
          <dd className={detailValueClass(variant)}>{detail.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function NotificationRelativeTime({ createdAt, variant }: { createdAt: Date | string; variant: BodyVariant }) {
  const date = new Date(createdAt);
  const className =
    variant === 'column'
      ? 'text-muted-foreground text-xs whitespace-nowrap'
      : variant === 'inline'
        ? 'text-muted-foreground text-xs whitespace-normal'
        : 'text-muted-foreground text-[10px]';
  return (
    <span className={className} title={date.toLocaleString()}>
      {formatDistanceToNow(date, { addSuffix: true })}
    </span>
  );
}

export function NotificationRowActions({
  href,
  readAt,
  onMarkRead,
  isPending,
  variant,
}: {
  href: string | null;
  readAt: Date | null;
  onMarkRead: () => void;
  isPending: boolean;
  variant: ActionVariant;
}) {
  const safeHref = href ? safeInternalPath(href) : undefined;
  if (!safeHref && readAt) return null;
  const buttonVariant = variant === 'inline' ? 'secondary' : 'ghost';
  const buttonClass = variant === 'inline' ? 'h-10 px-3 text-xs' : 'px-2';
  return (
    <div
      className={
        variant === 'inline' ? 'ml-auto flex flex-wrap items-center gap-1.5' : 'flex items-center justify-end gap-1'
      }
      onClick={(event) => event.stopPropagation()}
    >
      {safeHref ? (
        <Button asChild variant={buttonVariant} size="sm" className={buttonClass}>
          <Link to={safeHref} onClick={onMarkRead}>
            Open
          </Link>
        </Button>
      ) : null}
      {!readAt ? (
        <Button variant={buttonVariant} size="sm" className={buttonClass} disabled={isPending} onClick={onMarkRead}>
          Mark read
        </Button>
      ) : null}
    </div>
  );
}
