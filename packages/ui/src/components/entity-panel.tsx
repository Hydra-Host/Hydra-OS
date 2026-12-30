import type { LinkOptions } from '@tanstack/react-router';
import { ExternalLink, type LucideIcon } from 'lucide-react';
import * as React from 'react';

import { Button } from './button';
import { ButtonLink } from './button-link';
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from './sheet';
import { Skeleton } from './skeleton';

const STEP_KEYS: Record<string, 1 | -1> = { ArrowDown: 1, ArrowUp: -1 };

function isEditing(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  );
}

/** Right-hand row panel: Escape closes (base-ui), arrow up/down call `onStep` so the list can move to the neighbouring row. */
export function EntityPanelSheet({
  open,
  onOpenChange,
  onStep,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStep?: (delta: 1 | -1) => void;
  children: React.ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full overflow-y-auto sm:max-w-[50vw]"
        onKeyDown={(event) => {
          const delta = STEP_KEYS[event.key];
          if (!delta || !onStep || isEditing(event.target)) return;
          event.preventDefault();
          onStep(delta);
        }}
      >
        {children}
      </SheetContent>
    </Sheet>
  );
}

/** Kind icon, entity name and its status badge. */
export function EntityPanelHeader({
  icon: Icon,
  title,
  status,
}: {
  icon: LucideIcon;
  title: string;
  status?: React.ReactNode;
}) {
  return (
    <SheetHeader>
      <div className="flex items-center gap-2 pr-6">
        <Icon className="text-text-muted h-5 w-5 shrink-0" />
        <SheetTitle className="truncate text-xl">{title}</SheetTitle>
        {status}
      </div>
    </SheetHeader>
  );
}

/** Related-object counts, e.g. "Interfaces 52 · Cables 48". */
export function EntityPanelCounts({ counts }: { counts: { label: string; value: number }[] }) {
  if (counts.length === 0) return null;
  return (
    <p className="text-text-muted text-sm">
      {counts.map((count, index) => (
        <React.Fragment key={count.label}>
          {index > 0 && <span className="px-1.5">·</span>}
          {count.label} <span className="text-text-primary font-medium">{count.value}</span>
        </React.Fragment>
      ))}
    </p>
  );
}

/** Close · actions · "Open full page" (omitted while the kind has no full page). */
export function EntityPanelFooter({
  onClose,
  actions,
  fullPage,
}: {
  onClose: () => void;
  actions?: React.ReactNode;
  fullPage?: LinkOptions;
}) {
  return (
    <SheetFooter className="mt-6">
      <Button variant="outline" onClick={onClose}>
        Close
      </Button>
      {actions}
      {fullPage && (
        <ButtonLink {...fullPage}>
          <ExternalLink className="mr-2 h-4 w-4" />
          Open full page
        </ButtonLink>
      )}
    </SheetFooter>
  );
}

export function EntityPanelSkeleton() {
  return (
    <>
      <SheetHeader>
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-5 w-64" />
      </SheetHeader>
      <div className="mt-6 space-y-4">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    </>
  );
}

export interface PanelConfig<T> {
  /** Wraps the same detail query the full page uses, so the cache is shared. */
  useItem: (id: string) => { item: T | null; isPending: boolean };
  title: (item: T) => string;
  status?: (item: T) => React.ReactNode;
  counts?: (item: T) => { label: string; value: number }[];
  /** `DetailSection` blocks: key fields as `SummaryRow`s, linked objects as chips. */
  sections: (item: T) => React.ReactNode;
  /** Extra footer buttons between Close and "Open full page"; `panel.onClose` closes the panel, e.g. after a delete. */
  actions?: (item: T, panel: { onClose: () => void }) => React.ReactNode;
  fullPage?: (item: T) => LinkOptions;
}

export interface PanelContentProps {
  id: string;
  onClose: () => void;
}

export type PanelContent = React.ComponentType<PanelContentProps>;

/** Builds a panel body for one entity kind; the registry stores the result, so `T` never leaks. */
export function definePanel<T>(icon: LucideIcon, config: PanelConfig<T>): PanelContent {
  return function PanelBody({ id, onClose }: PanelContentProps) {
    const { item, isPending } = config.useItem(id);

    if (isPending) return <EntityPanelSkeleton />;
    if (!item) {
      return (
        <div className="flex h-full items-center justify-center">
          <p className="text-muted-foreground">Not found.</p>
        </div>
      );
    }

    return (
      <>
        <EntityPanelHeader icon={icon} title={config.title(item)} status={config.status?.(item)} />
        <div className="mt-6 space-y-5">
          {config.counts && <EntityPanelCounts counts={config.counts(item)} />}
          {config.sections(item)}
        </div>
        <EntityPanelFooter
          onClose={onClose}
          actions={config.actions?.(item, { onClose })}
          fullPage={config.fullPage?.(item)}
        />
      </>
    );
  };
}

export interface EntityPanelProps<K extends string> {
  kind: K;
  /** Row id from `useServerTable().panelId`; `undefined` closes the panel. */
  id: string | undefined;
  onClose: () => void;
  /** Arrow up/down inside the panel; wire to `useServerTable().stepPanel`. */
  onStep?: (delta: 1 | -1) => void;
}

/** Row side panel for list pages, resolved through the app's per-kind registry (an explicit map: code splitting would leave side-effect registration empty). */
export function createEntityPanel<K extends string>(registry: Partial<Record<K, PanelContent>>) {
  return function EntityPanel({ kind, id, onClose, onStep }: EntityPanelProps<K>) {
    // Keeps the last item on screen while the sheet slides out after `id` is cleared.
    const lastId = React.useRef(id);
    if (id !== undefined) lastId.current = id;

    const Content: PanelContent | undefined = registry[kind];
    if (!Content || lastId.current === undefined) return null;

    return (
      <EntityPanelSheet
        open={id !== undefined}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        onStep={onStep}
      >
        <Content id={lastId.current} onClose={onClose} />
      </EntityPanelSheet>
    );
  };
}
