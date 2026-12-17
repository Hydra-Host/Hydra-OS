import { Clock } from 'lucide-react';
import { useRef } from 'react';

import {
  browserTimeZone,
  computerZoneName,
  dayShift,
  type DayShift,
  formatClock,
  formatMonthDay,
  formatTriggerLabel,
} from '../lib/time-zone';
import { Popover, PopoverContent, PopoverTrigger } from './popover';

/** A timestamp in the viewer's zone that opens a UTC conversion on hover or keyboard focus. */
export function TimeConversion({ value }: { value: Date | null }) {
  const openingFromFocus = useRef(false);
  const closedByEscape = useRef(false);
  const instant = value ? new Date(value) : null;
  if (!instant || Number.isNaN(instant.getTime())) return <span>—</span>;

  const computerZone = browserTimeZone();

  return (
    <Popover
      onOpenChange={(open, { reason }) => {
        // Escape returns focus to the trigger, which must not open the card again.
        closedByEscape.current = !open && reason === 'escape-key';
      }}
    >
      <PopoverTrigger
        type="button"
        openOnHover
        delay={0}
        closeDelay={120}
        className="text-text-primary focus-visible:ring-ring inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium focus-visible:ring-2 focus-visible:outline-none"
        // Timestamps sit in clickable rows; opening the card must not also open the row.
        onClick={(event) => event.stopPropagation()}
        onBlur={() => {
          closedByEscape.current = false;
        }}
        onFocus={(event) => {
          const button = event.currentTarget;
          if (openingFromFocus.current || closedByEscape.current) return;
          if (button.getAttribute('aria-expanded') === 'true') return;
          // Pointer clicks focus the control too. Only a keyboard focus should open the card before Enter or Space.
          if (!button.matches(':focus-visible')) return;
          openingFromFocus.current = true;
          button.click();
          openingFromFocus.current = false;
        }}
      >
        <Clock aria-hidden="true" className="text-text-muted" size={13} />
        <span className="underline decoration-solid underline-offset-4">
          {formatTriggerLabel(instant, computerZone)}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto min-w-80 p-0 font-sans">
        <ConversionCard instant={instant} computerZone={computerZone} />
      </PopoverContent>
    </Popover>
  );
}

// Rendered only while the card is open, so closed timestamps skip the conversion work.
function ConversionCard({ instant, computerZone }: { instant: Date; computerZone: string }) {
  return (
    <div className="flex flex-col">
      <p className="border-border-dim text-text-primary border-b px-3 py-2 text-sm font-semibold">Time conversion</p>
      <div className="flex flex-col gap-1.5 px-3 py-2.5">
        <ConversionRow
          label={computerZoneName(instant, computerZone)}
          instant={instant}
          timeZone={computerZone}
          shift={dayShift(instant, computerZone)}
        />
        <ConversionRow label="UTC" instant={instant} timeZone="UTC" />
      </div>
    </div>
  );
}

function ConversionRow({
  label,
  instant,
  timeZone,
  shift,
}: {
  label: string;
  instant: Date;
  timeZone: string;
  shift?: DayShift | null;
}) {
  return (
    <div className="grid grid-cols-[minmax(9rem,1fr)_4.75rem_auto] items-baseline gap-x-3">
      <span className="text-text-muted text-sm">{label}</span>
      <span className="text-text-primary text-sm tabular-nums">{formatClock(instant, timeZone)}</span>
      <span className="text-text-primary flex items-baseline justify-end gap-1 text-sm tabular-nums">
        <span>{formatMonthDay(instant, timeZone, true)}</span>
        {shift ? (
          <span className="text-text-muted" role="img" aria-label={shift === 'next' ? 'next day' : 'previous day'}>
            {shift === 'next' ? '↑' : '↓'}
          </span>
        ) : null}
      </span>
    </div>
  );
}
