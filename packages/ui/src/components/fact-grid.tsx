import { Children, Fragment, isValidElement, type ReactNode } from 'react';

import { cn } from './utils';

function cardCount(children: ReactNode): number {
  return Children.toArray(children).reduce<number>((count, child) => {
    if (isValidElement<{ children?: ReactNode }>(child) && (child.type === Fragment || child.type === FactStack)) {
      return count + cardCount(child.props.children);
    }
    return count + 1;
  }, 0);
}

/** One or two cards stay halves on `2xl`, so no third column is left empty. A `FactStack` counts by its cards. */
export function FactGrid({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        'grid grid-cols-1 gap-4 sm:grid-cols-2',
        cardCount(children) <= 2 ? '2xl:grid-cols-2' : '2xl:grid-cols-3',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Cards stacked in one cell below `2xl`, one column each on `2xl`. Place it as a direct `FactGrid` child:
 * the grid counts the cards inside it. */
export function FactStack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-4 2xl:contents">{children}</div>;
}
