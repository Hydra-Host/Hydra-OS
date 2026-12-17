import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@repo/ui/components/alert-dialog';
import { Button } from '@repo/ui/components/button';
import { unwrapErrorMessage } from '@repo/utils';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useSingleFlight } from '../hooks/use-single-flight';

interface BulkDecommissionItem {
  id: string;
  name: string;
}

interface BulkDecommissionResponse {
  status: number;
  body: {
    succeeded?: number;
    failed?: Array<{ id?: string; message?: string }>;
    requested?: number;
  };
}

export interface BulkDecommissionDialogProps {
  items: BulkDecommissionItem[];
  entityLabel: { singular: string; plural: string };
  queryKey: string[];
  isPending: boolean;
  mutateAsync: (args: { body: { ids: string[] } }) => Promise<BulkDecommissionResponse>;
  onClose: () => void;
  onSuccess: () => void;
}

/** Confirms a partial-success bulk decommission and reports how many of the submitted ids went through. */
export function BulkDecommissionDialog({
  items,
  entityLabel,
  queryKey,
  isPending,
  mutateAsync,
  onClose,
  onSuccess,
}: BulkDecommissionDialogProps) {
  const queryClient = useQueryClient();
  const runOnce = useSingleFlight();
  const { singular, plural } = entityLabel;

  const handleConfirm = () =>
    runOnce(async () => {
      try {
        const response = await mutateAsync({ body: { ids: items.map((item) => item.id) } });
        if (response.status !== 200) return;

        const { succeeded = 0, failed = [], requested = items.length } = response.body;
        if (succeeded === 0) {
          toast.error(`Decommission failed: all ${requested} requests failed.`);
          return;
        }

        await queryClient.invalidateQueries({ queryKey });

        if (failed.length === 0) {
          toast.success(`Decommissioned ${succeeded} ${succeeded === 1 ? singular : plural}`);
        } else {
          toast.warning(`Decommissioned ${succeeded} / ${requested}; ${failed.length} failed.`);
        }
        onSuccess();
      } catch (error) {
        toast.error(unwrapErrorMessage(error, `Failed to decommission ${plural}`));
      }
    });

  return (
    <AlertDialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <AlertDialogContent className="sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle>Bulk Decommission {plural}</AlertDialogTitle>
          <AlertDialogDescription>
            You are about to decommission {items.length} {items.length === 1 ? singular : plural}. This action cannot be
            undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="max-h-48 overflow-y-auto rounded-md border p-3">
          <ul className="space-y-2">
            {items.map((item) => (
              <li key={item.id} className="text-sm">
                <span className="font-medium">{item.name}</span>
                <div className="text-muted-foreground font-mono text-xs">{item.id}</div>
              </li>
            ))}
          </ul>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <Button variant="destructive" onClick={handleConfirm} disabled={isPending}>
            {isPending
              ? `Decommissioning ${items.length}...`
              : `Decommission ${items.length} ${items.length === 1 ? singular : plural}`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
