import { useMemo } from 'react';
import { useForm, useWatch } from 'react-hook-form';

import type { ScannedDevice } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@repo/ui/components/dialog';
import { FormTextarea } from '@repo/ui/form/form-textarea';

import { SESSION_ONLY_NOTE } from './credentials-popover';
import { pluralize, type DeviceCredentials } from './model';
import { matchPastedRows, PASTE_FIELD_LABELS } from './tabular-paste';

export function TabularPasteDialog({
  open,
  onOpenChange,
  devices,
  getCreds,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  devices: ScannedDevice[];
  getCreds: (key: string) => DeviceCredentials;
  onApply: (patches: Record<string, Partial<DeviceCredentials>>) => void;
}) {
  const { control, handleSubmit, reset } = useForm({ defaultValues: { rows: '' } });
  const text = useWatch({ control, name: 'rows' });
  const match = useMemo(() => matchPastedRows(text, devices, getCreds), [text, devices, getCreds]);
  const fillCount = Object.keys(match.patches).length;
  const close = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Paste from a spreadsheet</DialogTitle>
          <DialogDescription>
            Paste rows from a spreadsheet or a CSV file, with their header row. The columns can be in any order and
            under any titles. Rows are matched to detected servers by BMC IP, BMC MAC, serial or NIC MAC, then fill in
            the username, password, OS IP and a missing BMC MAC. {SESSION_ONLY_NOTE}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4"
          onSubmit={handleSubmit(() => {
            onApply(match.patches);
            close(false);
          })}
        >
          <FormTextarea
            control={control}
            name="rows"
            label="Spreadsheet rows"
            placeholder={'BMC IP\tUsername\tPassword\n10.0.0.11\troot\t…'}
            rows={10}
            wrap="off"
            autoFocus
          />

          {match.rowCount > 0 && (
            <div className="space-y-1 text-sm" role="status">
              <p>Columns found:{match.columns.length === 0 && ' none'}</p>
              <ul className="ml-4 list-disc">
                {match.columns.map(({ field, header }) => (
                  <li key={field}>{`${PASTE_FIELD_LABELS[field]} from "${header}"`}</li>
                ))}
              </ul>
              {match.guessed.length > 0 && (
                <p className="text-amber-700 dark:text-amber-400">
                  Guessed without a title: {match.guessed.map((field) => PASTE_FIELD_LABELS[field]).join(', ')}. Check
                  the columns before filling.
                </p>
              )}
              {match.invalidMacs > 0 && (
                <p className="text-amber-700 dark:text-amber-400">
                  {pluralize(match.invalidMacs, 'BMC MAC value')} skipped: not a MAC address of six octets.
                </p>
              )}
              {match.conflictingRows > 0 && (
                <p className="text-amber-700 dark:text-amber-400">
                  {pluralize(match.conflictingRows, 'row')} skipped: the columns name different servers.
                </p>
              )}
              <p>
                Parsed {pluralize(match.rowCount, 'server')}, {match.matchedDevices} matched to a detected device
              </p>
              <p className="font-medium">
                {match.matchedDevices === 0
                  ? 'No row names a detected server by its BMC IP, BMC MAC or serial'
                  : fillCount === 0
                    ? 'Nothing to fill: no matched row holds a value the server lacks'
                    : `Details determined for ${pluralize(fillCount, 'server')}`}
              </p>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={fillCount === 0}>
              Fill {pluralize(fillCount, 'server')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
