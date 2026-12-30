import type { NetplanPhase } from '@repo/api-client';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { Button } from '@repo/ui/components/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SelectWrapper,
} from '@repo/ui/components/select';
import { Skeleton } from '@repo/ui/components/skeleton';
import { useCopyToClipboard } from '@repo/ui/hooks/use-copy-to-clipboard';
import { isRecord, unwrapErrorMessage } from '@repo/utils';
import { Check, Clipboard, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

export interface NetplanViewerProps {
  phase: NetplanPhase;
  yaml?: string;
  isLoading: boolean;
  error?: unknown;
  onPhaseChange: (phase: NetplanPhase) => void;
  /** Extra header controls rendered next to the phase picker; the main web passes none. */
  action?: ReactNode;
}

interface ErrorPresentation {
  title: string;
  fallback: string;
  variant: 'destructive' | 'warning';
}

const ERROR_PRESENTATIONS: Record<number, ErrorPresentation> = {
  401: { title: 'Authentication required', fallback: 'Sign in again to view Netplan.', variant: 'destructive' },
  403: { title: 'Permission denied', fallback: 'You do not have access to this device.', variant: 'destructive' },
  404: { title: 'Netplan unavailable', fallback: 'The device or its Netplan data was not found.', variant: 'warning' },
  422: {
    title: 'Unable to render Netplan',
    fallback: 'The device networking data is incomplete or inconsistent.',
    variant: 'warning',
  },
  502: {
    title: 'Netplan service unavailable',
    fallback: 'The upstream renderer could not complete the request.',
    variant: 'warning',
  },
  503: {
    title: 'Netplan proxy not configured',
    fallback: 'The admin Netplan proxy is not configured on this environment.',
    variant: 'warning',
  },
};

function errorPresentation(status: number | undefined): ErrorPresentation {
  return (
    ERROR_PRESENTATIONS[status ?? 0] ?? {
      title: 'Failed to load Netplan',
      fallback: 'The Netplan configuration could not be loaded.',
      variant: 'destructive',
    }
  );
}

function ErrorState({ error }: { error: unknown }) {
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  const presentation = errorPresentation(status);

  return (
    <Alert variant={presentation.variant}>
      <TriangleAlert className="h-4 w-4" />
      <AlertTitle>{presentation.title}</AlertTitle>
      <AlertDescription>{unwrapErrorMessage(error, presentation.fallback)}</AlertDescription>
    </Alert>
  );
}

const PHASE_OPTIONS: { value: NetplanPhase; label: string }[] = [
  { value: 'live', label: 'Live / rescue' },
  { value: 'deploy', label: 'Deploy / target OS' },
];

export function NetplanViewer({ phase, yaml, isLoading, error, onPhaseChange, action }: NetplanViewerProps) {
  const { copy, copied } = useCopyToClipboard();

  const handlePhaseChange = (value: string) => onPhaseChange(value as NetplanPhase);

  return (
    <Card>
      <CardHeader className="grid-cols-[1fr_auto]">
        <CardTitle>Netplan</CardTitle>
        <CardDescription className="col-start-1">
          Rendered network configuration for the selected boot phase.
        </CardDescription>
        <CardAction className="flex flex-wrap items-end gap-2 whitespace-nowrap max-sm:col-span-full max-sm:row-span-1 max-sm:row-start-3 max-sm:justify-self-start sm:justify-end">
          {action}
          <div className="w-50">
            <SelectWrapper label="Phase">
              <Select value={phase} onValueChange={handlePhaseChange} disabled={isLoading}>
                <SelectTrigger aria-label="Netplan phase">
                  <SelectValue>{PHASE_OPTIONS.find((option) => option.value === phase)?.label}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {PHASE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SelectWrapper>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mb-px"
            disabled={!yaml || isLoading}
            onClick={() => yaml && void copy(yaml)}
          >
            {copied ? <Check className="h-4 w-4" /> : <Clipboard className="h-4 w-4" />}
            {copied ? 'Copied' : 'Copy YAML'}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="space-y-2" role="status" aria-label="Loading Netplan">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : error ? (
          <ErrorState error={error} />
        ) : yaml ? (
          <pre className="bg-bg-secondary border-border max-h-[70vh] overflow-auto rounded-sm border p-4 text-xs leading-5 whitespace-pre">
            <code>{yaml}</code>
          </pre>
        ) : (
          <ErrorState error={new Error('No Netplan configuration was returned.')} />
        )}
      </CardContent>
    </Card>
  );
}
