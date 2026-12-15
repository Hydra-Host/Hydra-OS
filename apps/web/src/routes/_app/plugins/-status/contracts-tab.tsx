import type { PluginConfigLayer, PluginContractBinding } from '@repo/api-client';
import { bindingBound, bindingWhy } from '@repo/api-client';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';

const EMPTY = '—';
const WRAP = 'break-words whitespace-normal';

function otherCandidates(row: PluginContractBinding): string[] {
  return row.provider === null ? [] : row.candidates.filter((candidate) => candidate !== row.provider);
}

export function ContractsTab({ bindings, layers }: { bindings: PluginContractBinding[]; layers: PluginConfigLayer[] }) {
  if (bindings.length === 0) return <p className="text-text-muted text-sm">No plugin provides a contract.</p>;

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-[36%]">Contract</TableHead>
          <TableHead className="w-[18%]">Bound to</TableHead>
          <TableHead>Reason</TableHead>
          <TableHead className={WRAP}>Candidates that do not hold it</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {bindings.map((row) => (
          <TableRow key={`${row.contract}:${row.key ?? ''}`}>
            <TableCell className={WRAP}>
              <span className="text-text-primary block font-medium">{row.contract}</span>
              <span className="block text-xs">{`defined by ${row.definedBy} · runs on ${row.runsOn}`}</span>
            </TableCell>
            <TableCell className={WRAP}>{bindingBound(row)}</TableCell>
            <TableCell className={WRAP}>{bindingWhy(row, layers)}</TableCell>
            <TableCell className={WRAP}>{otherCandidates(row).join(', ') || EMPTY}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
