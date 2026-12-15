import * as React from 'react';

import { safeExternalHref } from '../lib/nav';

export interface SafeExternalLinkProps extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  href: string;
}

/** New-tab link for a stored URL; anything safeExternalHref rejects (javascript:, data:, …) renders as inert text. */
export function SafeExternalLink({ href, children, ...props }: SafeExternalLinkProps) {
  const safeHref = safeExternalHref(href);
  if (!safeHref) return <span>{children}</span>;
  return (
    <a href={safeHref} target="_blank" rel="noreferrer" {...props}>
      {children}
    </a>
  );
}
