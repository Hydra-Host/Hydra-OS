import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Button } from './button';

interface OffsetPaginationProps {
  offset: number;
  /** Rows on the current page. */
  shown: number;
  total: number;
  pageSize: number;
  /** Plural name of the rows, appended to the summary. */
  noun?: string;
  isBusy: boolean;
  onOffsetChange: (offset: number) => void;
}

/** Previous and Next for an offset-paged list, with a "Showing x–y of N" summary. */
export function OffsetPagination({
  offset,
  shown,
  total,
  pageSize,
  noun,
  isBusy,
  onOffsetChange,
}: OffsetPaginationProps) {
  const last = Math.min(offset + shown, total);
  return (
    <div className="text-text-muted flex items-center justify-between font-mono text-xs">
      <span>
        Showing {last > offset ? `${offset + 1}–${last}` : 0} of {total}
        {noun ? ` ${noun}` : ''}
      </span>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={offset === 0 || isBusy}
          onClick={() => onOffsetChange(Math.max(0, offset - pageSize))}
        >
          <ChevronLeft size={14} /> Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={offset + pageSize >= total || isBusy}
          onClick={() => onOffsetChange(offset + pageSize)}
        >
          Next <ChevronRight size={14} />
        </Button>
      </div>
    </div>
  );
}
