import { ClickToCopyString } from './click-to-copy-string';
import { cn } from './utils';

/** Prefixed id shown as its prefix plus the last six characters; a click copies the full id. */
export function ShortId({ value, className }: { value: string; className?: string }) {
  const prefix = value.slice(0, value.indexOf('_') + 1);
  return (
    // Copying must not also trigger the click handler of the row or card around it.
    <span className="inline-flex max-w-full self-start" onClick={(event) => event.stopPropagation()}>
      <ClickToCopyString
        value={value}
        displayValue={`${prefix}…${value.slice(-6)}`}
        className={cn('inline-flex w-fit [&>span]:text-xs', className)}
        tooltipSide="top"
      />
    </span>
  );
}
