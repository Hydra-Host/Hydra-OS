import type { PluginConfigLayer, PluginGrantRow } from '@repo/api-client';
import { grantSources } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';

const EMPTY = '—';
const WRAP = 'break-words whitespace-normal';

export function GrantsTab({ grants, layers }: { grants: PluginGrantRow[]; layers: PluginConfigLayer[] }) {
  if (grants.length === 0) return <p className="text-text-muted text-sm">No enabled plugin declares a capability.</p>;

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Plugin</TableHead>
          <TableHead>Granted</TableHead>
          <TableHead>Granted by</TableHead>
          <TableHead>Not granted</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {grants.map((row) => (
          <TableRow key={row.pluginId}>
            <TableCell className={`${WRAP} font-medium`}>{row.pluginId}</TableCell>
            <TableCell className={WRAP}>
              {row.granted.length === 0 ? EMPTY : row.granted.map((item) => <div key={item}>{item}</div>)}
            </TableCell>
            <TableCell className={WRAP}>{grantSources(row, layers).join(', ') || EMPTY}</TableCell>
            <TableCell className={WRAP}>
              {row.missing.length === 0 ? EMPTY : <Badge variant="destructive">{row.missing.join(', ')}</Badge>}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
