import { Link, useLocation } from '@tanstack/react-router';
import { Fragment, useEffect, useState } from 'react';

export interface Crumb {
  id: string;
  label: string;
  /** Omit for a crumb that should not be a link. */
  path?: string;
  /** Stays in the muted colour even when it is the last crumb (used for the owning nav section). */
  muted?: boolean;
}

/** Header breadcrumb line that types itself out on every route change. */
export function BreadcrumbTypewriter({ crumbs }: { crumbs: Crumb[] }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const fullText = crumbs.map((item) => `/ ${item.label}`).join(' ');

  const [count, setCount] = useState(0);

  useEffect(() => {
    setCount(0);
  }, [fullText, pathname]);

  useEffect(() => {
    if (count < fullText.length) {
      const timer = setTimeout(() => setCount((c) => c + 1), 30);
      return () => clearTimeout(timer);
    }
  }, [count, fullText.length]);

  if (crumbs.length === 0) return null;

  const cursor = (
    <span
      data-slot="crumb-cursor"
      className="bg-accent relative top-[1px] left-[2px] inline-block h-[12px] w-[6px] shadow-[0_0_4px_var(--color-accent-glow)]"
    />
  );

  let pos = 0;
  return (
    <div className="flex min-w-0 items-center overflow-hidden font-mono text-xs leading-tight font-bold sm:text-sm">
      {crumbs.map((item, index) => {
        const isLast = index === crumbs.length - 1;
        const start = pos;
        const labelStart = start + 2;
        const labelEnd = labelStart + item.label.length;
        pos = labelEnd + (isLast ? 0 : 1);

        const slashVisible = count > start;
        const labelVisible = Math.max(0, Math.min(count - labelStart, item.label.length));
        const cursorAfterSlash = count >= start + 1 && count < labelStart;
        const cursorInLabel = count >= labelStart && (isLast ? count < labelEnd : count <= labelEnd + 1);

        const text = (
          <>
            {item.label.slice(0, labelVisible)}
            {cursorInLabel && cursor}
            {labelVisible < item.label.length && (
              <span className="invisible" aria-hidden="true">
                {item.label.slice(labelVisible)}
              </span>
            )}
          </>
        );
        const linkable = !isLast && item.path !== undefined;

        return (
          <Fragment key={item.id}>
            <span className="text-accent-glow mx-px sm:mx-0.5">
              {slashVisible ? '/' : <span className="invisible">/</span>}
            </span>
            {cursorAfterSlash && cursor}
            {linkable ? (
              <Link to={item.path} className="text-muted-foreground hover:text-foreground">
                {text}
              </Link>
            ) : (
              <span className={isLast && !item.muted ? 'text-accent-glow' : 'text-muted-foreground'}>{text}</span>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
