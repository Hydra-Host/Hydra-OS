import { createLink } from '@tanstack/react-router';
import { Clipboard, ClipboardCheck, type LucideIcon } from 'lucide-react';
import * as React from 'react';

import { useCopyToClipboard } from '../hooks/use-copy-to-clipboard';
import { type EntityKindDef, isExternalEntityLink } from './link-chip';
import { cn } from './utils';

// -ml-px/-mt-px collapse the borders of touching boxes into one line; `HeaderFacts` pads them back
// and flags the outer corners, which round under the modern style (retro radii are 0).
const BOX_CLASS =
  'border-border bg-bg-primary -mt-px -ml-px flex w-1/2 min-w-0 flex-col gap-1 border px-3 py-2 text-left sm:w-auto sm:max-w-80 sm:min-w-40 data-tl:rounded-tl-lg data-tr:rounded-tr-lg data-bl:rounded-bl-lg data-br:rounded-br-lg';
const INTERACTIVE_CLASS =
  'group hover:bg-hover-bg focus-visible:ring-accent transition-colors focus-visible:relative focus-visible:ring-2 focus-visible:outline-none';

export interface HeaderFactProps {
  label: string;
  icon: LucideIcon;
  /** The value; `null`, `undefined`, `false` or `''` renders no box. */
  children?: React.ReactNode;
}

const isEmptyFact = (value: React.ReactNode): value is null | undefined | false | '' =>
  value === null || value === undefined || value === false || value === '';

function FactBody({ label, icon: Icon, children, trailing }: HeaderFactProps & { trailing?: React.ReactNode }) {
  return (
    <>
      <span className="text-text-muted font-mono text-xs font-bold tracking-widest uppercase">{label}</span>
      <span className="text-text-muted flex min-w-0 items-center gap-2 text-xs">
        <Icon className="size-3.5 shrink-0" />
        <span
          className="group-hover:text-accent min-w-0 truncate"
          title={typeof children === 'string' ? children : undefined}
        >
          {children}
        </span>
        {trailing}
      </span>
    </>
  );
}

/** Static fact box: uppercase label over an icon and a value; an empty value renders nothing. */
export function HeaderFact(props: HeaderFactProps) {
  if (isEmptyFact(props.children)) return null;
  return (
    <div className={BOX_CLASS}>
      <FactBody {...props} />
    </div>
  );
}

const HeaderFactAnchor = React.forwardRef<HTMLAnchorElement, HeaderFactProps & React.ComponentPropsWithoutRef<'a'>>(
  ({ label, icon, children, className, ...props }, ref) =>
    isEmptyFact(children) ? null : (
      <a ref={ref} className={cn(BOX_CLASS, INTERACTIVE_CLASS, className)} {...props}>
        <FactBody label={label} icon={icon}>
          {children}
        </FactBody>
      </a>
    ),
);
HeaderFactAnchor.displayName = 'HeaderFactAnchor';

/** Fact box for a foreign key: the whole box navigates to the target. */
export const HeaderFactLink = createLink(HeaderFactAnchor);

/** Fact box that opens an outside URL in a new tab. */
export function HeaderFactExternal({ href, ...props }: HeaderFactProps & { href: string }) {
  return <HeaderFactAnchor href={href} target="_blank" rel="noopener noreferrer" {...props} />;
}

function CopyBox({ label, icon, value }: Omit<HeaderFactProps, 'children'> & { value: string }) {
  const { copied, copy } = useCopyToClipboard();
  const CopyIcon = copied ? ClipboardCheck : Clipboard;
  return (
    <button type="button" className={cn(BOX_CLASS, INTERACTIVE_CLASS)} onClick={() => void copy(value)}>
      <FactBody
        label={label}
        icon={icon}
        trailing={
          <CopyIcon className="ml-auto size-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
        }
      >
        {value}
      </FactBody>
    </button>
  );
}

/** Fact box that copies its value to the clipboard on click; an empty value renders nothing. */
export function HeaderFactCopy({
  value,
  ...props
}: Omit<HeaderFactProps, 'children'> & { value: string | null | undefined }) {
  return isEmptyFact(value) ? null : <CopyBox value={value} {...props} />;
}

export interface EntityFactProps<K extends string> {
  label: string;
  kind: K;
  /** `null` renders nothing. */
  target: { id: string; name: string } | null;
}

/** Builds an app's `EntityFact` from the same kind table as its `EntityChip`. */
export function createEntityFact<K extends string>(kinds: Record<K, EntityKindDef>) {
  return function EntityFact({ label, kind, target }: EntityFactProps<K>) {
    const { icon, route } = kinds[kind];
    const link = target && route ? route(target.id) : null;
    if (!target || !link) {
      return (
        <HeaderFact label={label} icon={icon}>
          {target?.name}
        </HeaderFact>
      );
    }
    if (isExternalEntityLink(link)) {
      return (
        <HeaderFactExternal href={link.href} label={label} icon={icon}>
          {target.name}
        </HeaderFactExternal>
      );
    }
    return (
      <HeaderFactLink {...link} label={label} icon={icon}>
        {target.name}
      </HeaderFactLink>
    );
  };
}
