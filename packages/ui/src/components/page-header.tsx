import * as React from 'react';

interface PageHeaderProps {
  /** Heading element for the title; pass `h2` inside a shell that already renders the page `h1`. */
  as?: 'h1' | 'h2' | 'h3';
  /** `detail` draws the grey band: `description` and badges beside the title (wrapping under it when the row is full), then `facts` and `tags`; tabs sit under the band. */
  variant?: 'default' | 'detail';
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Badges, chips and `Key: value` facts; laid out as one wrapping row. Never the record id. Status badges only in `detail`. */
  meta?: React.ReactNode;
  /** `detail` only: at most six `HeaderFact` boxes, joined into one strip under the title. */
  facts?: React.ReactNode;
  /** Detail pages only: the tag editor, on its own line under `meta` (under `facts` in `detail`). */
  tags?: React.ReactNode;
  actions?: React.ReactNode;
  /** Rendered under the title row, typically the page's tab strip. */
  children?: React.ReactNode;
}

// header-fact.tsx rounds each of these with a literal Tailwind variant; header-fact.spec.tsx pins the pairing.
export const HEADER_FACT_CORNERS = ['data-tl', 'data-tr', 'data-bl', 'data-br'] as const;

// The strip's literal nowrap threshold fits this many boxes at header-fact.tsx's minimum width; header-facts.spec.tsx pins it.
export const HEADER_FACTS_PER_LINE = 6;

/** Flags the corners on the outline of the wrapped strip; corners where boxes touch stay square. */
function markOuterCorners(strip: HTMLElement) {
  const rows: HTMLElement[][] = [];
  for (const box of strip.children) {
    if (!(box instanceof HTMLElement)) continue;
    const row = rows.at(-1);
    if (row && row[0]?.offsetTop === box.offsetTop) row.push(box);
    else rows.push([box]);
  }
  const rightOf = (box: HTMLElement) => box.offsetLeft + box.offsetWidth;
  // A neighbour row that ends left of a box's right edge leaves that corner on the outline.
  const exposes = (row: HTMLElement[] | undefined, right: number) => {
    const last = row?.at(-1);
    return !last || rightOf(last) < right - 1;
  };
  rows.forEach((row, r) => {
    row.forEach((box, i) => {
      const last = i === row.length - 1;
      const round = {
        'data-tl': r === 0 && i === 0,
        'data-tr': last && exposes(rows[r - 1], rightOf(box)),
        'data-bl': r === rows.length - 1 && i === 0,
        'data-br': last && exposes(rows[r + 1], rightOf(box)),
      };
      for (const corner of HEADER_FACT_CORNERS) box.toggleAttribute(corner, round[corner]);
    });
  });
}

/** Joined strip of `HeaderFact` boxes under a detail title; one line from 60rem (six boxes), wrapping below, rounding only its outer corners. */
export function HeaderFacts({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    const mark = () => markOuterCorners(strip);
    mark();
    // Boxes load their values on their own and the strip rewraps on resize, so both re-mark.
    const resize = new ResizeObserver(mark);
    resize.observe(strip);
    const mutation = new MutationObserver(mark);
    mutation.observe(strip, { childList: true, subtree: true, characterData: true });
    return () => {
      resize.disconnect();
      mutation.disconnect();
    };
  }, []);
  // the wrapper hides when every fact is empty
  return (
    <div className="@container/facts has-[>:empty]:hidden">
      <div ref={ref} className="flex flex-wrap pt-px pl-px @min-[60rem]/facts:flex-nowrap">
        {children}
      </div>
    </div>
  );
}

export function PageHeader({
  as: Heading = 'h1',
  variant = 'default',
  title,
  description,
  meta,
  facts,
  tags,
  actions,
  children,
}: PageHeaderProps) {
  const heading = <Heading className="text-accent text-2xl font-medium">{title}</Heading>;
  const actionGroup = actions && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div>;
  const descriptionLine = description && <p className="text-text-muted text-sm">{description}</p>;

  if (variant === 'detail') {
    return (
      <div className="space-y-4 font-mono">
        {/* -mx-4/-mt-4 bleed the band to the edges of the app shell's px-4 pt-4 content area. */}
        <div className="bg-bg-secondary border-border-dim -mx-4 -mt-4 space-y-4 border-b p-4">
          <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
            <div className="flex min-w-[min(100%,15rem)] flex-1 flex-wrap items-center gap-x-6 gap-y-2">
              {heading}
              {descriptionLine}
              {meta && <div className="flex flex-wrap items-center gap-2">{meta}</div>}
            </div>
            {actionGroup}
          </div>
          {facts && <HeaderFacts>{facts}</HeaderFacts>}
          {tags}
        </div>
        {children}
      </div>
    );
  }

  return (
    <div className="space-y-4 font-mono">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <div className="min-w-[min(100%,15rem)] flex-1 space-y-2">
          {heading}
          {descriptionLine}
          {meta && <div className="text-text-muted flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">{meta}</div>}
          {tags}
        </div>
        {actionGroup}
      </div>
      {children}
    </div>
  );
}
