import { Skeleton } from './skeleton';
import { TableCell, TableRow } from './table';

/** Placeholder rows that hold a table's height steady during a fetch. Render inside `TableBody`. */
export function TableSkeleton({ columns, rows = 6 }: { columns: number; rows?: number }) {
  return Array.from({ length: rows }, (_, row) => (
    <TableRow key={row} aria-hidden="true">
      {Array.from({ length: columns }, (_, column) => (
        <TableCell key={column}>
          <Skeleton className={column === 0 ? 'h-4 w-[70%]' : 'h-4 w-[45%]'} />
        </TableCell>
      ))}
    </TableRow>
  ));
}
