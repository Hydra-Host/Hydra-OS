import { createLink, type LinkOptions } from '@tanstack/react-router';
import { ArrowUpRight, type LucideIcon } from 'lucide-react';
import * as React from 'react';

import { cn } from './utils';

export const CHIP_CLASS =
  'border-border-dim bg-muted/40 text-foreground/90 inline-flex max-w-full items-center gap-1.5 rounded-sm border px-2 py-0.5 text-xs font-medium';

const LINK_CHIP_CLASS = `${CHIP_CLASS} group hover:border-primary/40 hover:bg-primary/10 hover:text-primary transition-colors`;

const TEXT_CLASS = 'inline-flex max-w-full items-baseline gap-1.5';

const TEXT_LINK_CLASS = `${TEXT_CLASS} text-primary hover:underline`;

const ICON_CLASS = 'text-muted-foreground group-hover:text-primary size-3.5 shrink-0 transition-colors';

const ChipsAsTextContext = React.createContext(false);

/** Chips inside render as plain (linked) text, so a card row reads as a value, not a button. */
export function ChipsAsText({ enabled = true, children }: { enabled?: boolean; children: React.ReactNode }) {
  return <ChipsAsTextContext.Provider value={enabled}>{children}</ChipsAsTextContext.Provider>;
}

export interface ChipProps {
  icon: LucideIcon;
  label: string;
  /** Trailing detail after the label, e.g. rack position or VRF. */
  secondary?: string;
}

function ChipContent({ icon: Icon, label, secondary, asText }: ChipProps & { asText: boolean }) {
  return (
    <>
      {asText ? null : <Icon className={ICON_CLASS} />}
      <span className="truncate">{label}</span>
      {secondary ? <span className="text-muted-foreground truncate">{secondary}</span> : null}
    </>
  );
}

/** Muted, non-navigating chip for an entity whose page does not exist yet. */
export function Chip(props: ChipProps) {
  const asText = React.useContext(ChipsAsTextContext);
  return (
    <span className={asText ? TEXT_CLASS : cn(CHIP_CLASS, 'opacity-60')}>
      <ChipContent {...props} asText={asText} />
    </span>
  );
}

export const ChipAnchor = React.forwardRef<HTMLAnchorElement, ChipProps & React.ComponentPropsWithoutRef<'a'>>(
  ({ icon, label, secondary, className, ...props }, ref) => {
    const asText = React.useContext(ChipsAsTextContext);
    const base = asText ? TEXT_LINK_CLASS : LINK_CHIP_CLASS;
    return (
      <a ref={ref} className={className ? cn(base, className) : base} {...props}>
        <ChipContent icon={icon} label={label} secondary={secondary} asText={asText} />
        {asText ? null : (
          <ArrowUpRight className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
        )}
      </a>
    );
  },
);
ChipAnchor.displayName = 'ChipAnchor';

/** Chip that acts in place, e.g. opens a side panel, instead of navigating. */
export const ChipButton = React.forwardRef<HTMLButtonElement, ChipProps & React.ComponentPropsWithoutRef<'button'>>(
  ({ icon, label, secondary, className, ...props }, ref) => {
    const asText = React.useContext(ChipsAsTextContext);
    return (
      <button
        ref={ref}
        type="button"
        className={cn(asText ? TEXT_LINK_CLASS : LINK_CHIP_CLASS, 'cursor-pointer', className)}
        {...props}
      >
        <ChipContent icon={icon} label={label} secondary={secondary} asText={asText} />
      </button>
    );
  },
);
ChipButton.displayName = 'ChipButton';

/** Link chip for a foreign key: icon + label, navigates to the target's detail page. */
export const LinkChip = createLink(ChipAnchor);

export interface ExternalEntityLink {
  /** Absolute URL, opened in a new tab. */
  href: string;
}

export function isExternalEntityLink(link: LinkOptions | ExternalEntityLink): link is ExternalEntityLink {
  return 'href' in link && typeof link.href === 'string' && !('to' in link);
}

export interface EntityKindDef {
  icon: LucideIcon;
  /** `null` while the kind has no detail page, or a function that returns `null` for an id it cannot link; the chip then renders muted and unlinked. */
  route: ((id: string) => LinkOptions | ExternalEntityLink | null) | null;
}

export interface EntityChipProps<K extends string> {
  kind: K;
  id: string;
  label: string;
  secondary?: string;
}

/** Builds an app's `EntityChip` from its kind table: `kind` picks the icon and the detail route. */
export function createEntityChip<K extends string>(kinds: Record<K, EntityKindDef>) {
  return function EntityChip({ kind, id, label, secondary }: EntityChipProps<K>) {
    const { icon, route } = kinds[kind];
    const link = route ? route(id) : null;
    if (!link) return <Chip icon={icon} label={label} secondary={secondary} />;
    if (isExternalEntityLink(link)) {
      return (
        <ChipAnchor
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          icon={icon}
          label={label}
          secondary={secondary}
          onClick={(e) => e.stopPropagation()}
        />
      );
    }
    return <LinkChip {...link} icon={icon} label={label} secondary={secondary} onClick={(e) => e.stopPropagation()} />;
  };
}
