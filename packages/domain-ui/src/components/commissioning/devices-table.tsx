import { skipToken, useQuery } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronRight,
  Loader2,
  Maximize2,
  RefreshCw,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import {
  DEVICE_NAME_PREFIXES,
  type BootReadinessFinding,
  type CommissioningProgressItem,
  type ScannedDevice,
} from '@repo/api-client';

import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@repo/ui/components/dialog';
import { Input } from '@repo/ui/components/input';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@repo/ui/components/select';
import { Switch } from '@repo/ui/components/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@repo/ui/components/tooltip';
import { cn } from '@repo/ui/utils';
import { bootCodeSpec, formatDuration, type BootCode } from '@repo/utils';
import { ipxeTargetOptions } from '../../enum-options';
import { OnboardingAttemptPanel } from '../onboarding-attempt-panel';
import { OnboardingStatusCell } from '../onboarding-status-cell';
import { DeadlineCountdown } from '../saga-step-timeline';
import { StepIcon } from '../step-icon';
import { commissioningKeys, useCommissioningApi } from './commissioning-api';

import { CredentialsPopover, hasCredentials } from './credentials-popover';
import {
  BootDeviceChoiceSchema,
  buildPhases,
  COMMISSION_COLUMNS,
  compareSortCell,
  DeviceCredentialsSchema,
  formatMacInput,
  getPhaseStatus,
  identityKey,
  IpxeTargetChoiceSchema,
  lastFailedStep,
  liveOsChoices,
  LiveOsChoiceSchema,
  liveOsLabel,
  phaseFraction,
  type ColumnMinWidth,
  type CommissionColumnId,
  type CommissioningStatus,
  type DeviceCredentials,
  type PhaseStatus,
  type PhaseStepItem,
  type SortCol,
  type SortDir,
} from './model';
import { isAttemptInFlight, rowSortValue, type UnifiedRow } from './row-state';

const BOOT_DEVICE_LABELS = { pxe: 'Network (PXE)', cdrom: 'Virtual CD (BMC media)' } as const;

// radix select items cannot carry an empty value, so the inherit entry takes the model sentinel
const IPXE_TARGET_CHOICES = ipxeTargetOptions('Inherit from prefix').map((option) => ({
  label: option.label,
  value: option.value || 'inherit',
}));

export const STALLED_REMEDY = 'Check that the zone controller is online and the BMC is reachable.';

export interface CredentialsPrompt {
  key: string;
  message: string;
}

export interface ScannedActions {
  enrich: (d: ScannedDevice) => void;
  cancelEnrich: (d: ScannedDevice) => void;
  retryEnrich: (d: ScannedDevice) => void;
  validate: (d: ScannedDevice) => void;
  commission: (d: ScannedDevice) => void;
}

export interface ProgressActions {
  acknowledge: (deviceId: string) => void;
  cancel: (deviceId: string) => void;
  retry: (deviceId: string) => void;
  retryStep: (deviceId: string) => void;
}

function RadialProgress({ fraction, status, size = 14 }: { fraction: number; status: PhaseStatus; size?: number }) {
  const strokeWidth = 1;
  const c = size / 2;
  const r = c - strokeWidth / 2;
  const f = Math.max(0, Math.min(1, fraction));
  const fillClass =
    status === 'failed'
      ? 'fill-destructive'
      : status === 'complete'
        ? 'fill-green-500'
        : status === 'running'
          ? 'fill-blue-500'
          : 'fill-transparent';
  const angle = f * 2 * Math.PI;
  const x = c + r * Math.sin(angle);
  const y = c - r * Math.cos(angle);
  const wedge = `M ${c} ${c} L ${c} ${(c - r).toFixed(3)} A ${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(3)} ${y.toFixed(3)} Z`;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn(status === 'running' && 'animate-pulse')}
      aria-hidden
    >
      <circle cx={c} cy={c} r={r} className="fill-muted-foreground/15" />
      {f >= 1 ? (
        <circle cx={c} cy={c} r={r} className={fillClass} />
      ) : (
        f > 0 && <path d={wedge} className={fillClass} />
      )}
      <circle cx={c} cy={c} r={r} strokeWidth={strokeWidth} className="stroke-border fill-none" />
    </svg>
  );
}

export function stepTiming(step: PhaseStepItem, now: number): string | null {
  if (step.startedAt === null) return null;
  const startedMs = Date.parse(step.startedAt);
  if (step.completedAt !== null)
    return formatDuration(Math.max(0, Math.round((Date.parse(step.completedAt) - startedMs) / 1000)));
  if (step.status === 'running')
    return `running for ${formatDuration(Math.max(0, Math.floor((now - startedMs) / 1000)))}`;
  return null;
}

function StepDetailDialog({
  item,
  status,
  now,
  open,
  onOpenChange,
  onRetryStep,
}: {
  item: CommissioningProgressItem;
  status: CommissioningStatus;
  now: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRetryStep: () => void;
}) {
  const phases = useMemo(() => buildPhases(item, status), [item, status]);
  const failed = status === 'Failed' ? lastFailedStep(item.sagaSteps) : null;
  const title = item.bmcMac || item.bmcIp || 'Commissioning status';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-7xl flex-col">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Per-stage commissioning step detail</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="grid gap-4 md:grid-cols-4">
            {phases.map((phase) => (
              <div key={phase.key} className="border-border bg-card rounded-lg border">
                <div className="border-border flex items-center gap-2 border-b px-3 py-2.5">
                  <StepIcon status={getPhaseStatus(phase.progressSteps)} size={18} />
                  <h4 className="text-sm font-semibold">{phase.title}</h4>
                </div>
                <ul className="space-y-1.5 px-3 py-3">
                  {phase.items.map((step) => {
                    const timing = stepTiming(step, now);
                    return (
                      <li key={step.name} className="flex items-start gap-2">
                        <StepIcon status={step.status} size={16} className="mt-0.5 shrink-0" />
                        <span className="flex min-w-0 flex-col text-sm leading-tight">
                          <span className={cn('text-muted-foreground', step.status === 'failed' && 'text-destructive')}>
                            {step.label}
                          </span>
                          {(timing !== null || (step.status === 'running' && step.deadlineAtMs !== null)) && (
                            <span className="text-muted-foreground text-xs tabular-nums">
                              {timing}
                              {step.status === 'running' && step.deadlineAtMs !== null && (
                                <>
                                  {timing !== null && ' · '}
                                  <DeadlineCountdown deadlineAtMs={step.deadlineAtMs} />
                                </>
                              )}
                            </span>
                          )}
                        </span>
                        {step.status === 'failed' && status === 'Failed' && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive ml-auto h-5 px-1.5 text-xs"
                            aria-label={`Retry step ${step.label}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onRetryStep();
                              onOpenChange(false);
                            }}
                          >
                            <RefreshCw className="mr-0.5 h-3 w-3" />
                            Retry
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
          {status === 'Stalled' && <p className="text-muted-foreground mt-2 text-sm">{STALLED_REMEDY}</p>}
          {failed?.error && <p className="text-destructive mt-2 text-sm">{failed.error}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function BlockingFindingIcon({ code }: { code: BootCode }) {
  const text = `${code} ${bootCodeSpec(code).title}`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex" aria-label={text}>
          <TriangleAlert className="text-status-warning h-3.5 w-3.5" aria-hidden />
        </span>
      </TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}

function ActionButton({
  label,
  subject,
  onClick,
  disabled,
  pending,
  variant = 'outline',
  icon,
}: {
  label: string;
  subject: string;
  onClick: () => void;
  disabled?: boolean;
  pending?: boolean;
  variant?: 'outline' | 'default' | 'ghost';
  icon?: ReactNode;
}) {
  return (
    <Button
      size="sm"
      variant={variant}
      className="h-7 px-2 text-xs"
      disabled={disabled}
      aria-label={`${label} ${subject}`}
      onClick={onClick}
    >
      {pending ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : icon}
      {label}
    </Button>
  );
}

// both maps repeat the tier prefix as literal classes because the Tailwind scanner cannot see composed strings
const TIER_CELL: Record<ColumnMinWidth, string> = {
  0: '',
  48: 'hidden @3xl:table-cell',
  64: 'hidden @5xl:table-cell',
  80: 'hidden @7xl:table-cell',
  96: 'hidden @min-[96rem]:table-cell',
};

// a hidden cell does not remove its col, so the col hides at the same tier or the cells after it shift into its slot
const TIER_COL: Record<ColumnMinWidth, string> = {
  0: '',
  48: 'hidden @3xl:table-column',
  64: 'hidden @5xl:table-column',
  80: 'hidden @7xl:table-column',
  96: 'hidden @min-[96rem]:table-column',
};

const COL_WIDTH: Record<CommissionColumnId, string> = {
  bmcMac: 'w-40',
  bmcIp: 'w-32',
  nicMac: 'w-36',
  serial: 'w-28',
  manufacturer: 'w-32',
  capabilities: 'w-36',
  credentials: 'w-28',
  status: '',
  actions: 'w-44',
};

/** The expander column plus one per `COMMISSION_COLUMNS` entry. */
export const COLUMN_COUNT = COMMISSION_COLUMNS.length + 1;

export function colClass(id: CommissionColumnId): string {
  const column = COMMISSION_COLUMNS.find((candidate) => candidate.id === id);
  return cn(column !== undefined && TIER_COL[column.minWidth], COL_WIDTH[id]);
}

// (0,3,0) beats the shared row's `[tbody_&]:hover:bg-hover-bg/70`, so an open row does not lighten on hover
const OPEN_ROW_CLASS = 'data-[state=open]:bg-hover-bg data-[state=open]:hover:bg-hover-bg';

const stopRowToggle = (e: MouseEvent<HTMLElement>) => e.stopPropagation();

function BmcIpLink({ ip }: { ip: string | null }) {
  if (!ip) return '—';
  return (
    <a
      href={`https://${ip.includes(':') ? `[${ip}]` : ip}`}
      target="_blank"
      rel="noreferrer"
      className="underline-offset-2 hover:underline"
      onClick={stopRowToggle}
    >
      {ip}
    </a>
  );
}

export function cellClass(id: CommissionColumnId, extra?: string): string {
  const column = COMMISSION_COLUMNS.find((candidate) => candidate.id === id);
  return cn(
    column !== undefined && TIER_CELL[column.minWidth],
    'px-1.5',
    column?.align === 'right' && 'text-right',
    extra,
  );
}

function ScannedRow({
  row,
  zoneId,
  now,
  findings,
  blockingCode,
  creds,
  setCred,
  prompt,
  onDismissPrompt,
  validating,
  expanded,
  onToggleExpand,
  detailColSpan,
  actions,
  busy,
}: {
  row: Extract<UnifiedRow, { kind: 'scanned' }>;
  zoneId: string;
  now: number;
  findings: BootReadinessFinding[];
  blockingCode: BootCode | null;
  creds: DeviceCredentials;
  setCred: (key: string, patch: Partial<DeviceCredentials>) => void;
  prompt: CredentialsPrompt | null;
  onDismissPrompt: () => void;
  validating: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  detailColSpan: number;
  actions: ScannedActions;
  busy: boolean;
}) {
  const api = useCommissioningApi();
  const readZoneLiveOs = api.zoneLiveOs;
  const zoneLiveOsQuery = useQuery({
    queryKey: commissioningKeys.zoneLiveOs(zoneId),
    queryFn: readZoneLiveOs === undefined ? skipToken : () => readZoneLiveOs(zoneId),
  });
  const zoneLiveOs = zoneLiveOsQuery.data ?? null;
  const liveOsText = liveOsLabel(creds.liveOs, zoneLiveOs);
  const ipxeTargetText =
    IPXE_TARGET_CHOICES.find((choice) => choice.value === creds.ipxeBuildTarget)?.label ?? creds.ipxeBuildTarget;
  const d = row.device;
  const subject = d.bmcIp || d.bmcMac || 'device';
  const attempt = row.state.kind === 'enrich' ? row.state.attempt : null;
  const inFlight = isAttemptInFlight(attempt);
  const attemptNeedsRetry = attempt !== null && !inFlight && attempt.kind !== 'succeeded';
  const [credsOpen, setCredsOpen] = useState(false);
  const prompted = prompt?.key === row.key;
  const blocking = blockingCode === null ? null : <BlockingFindingIcon code={blockingCode} />;

  let action: ReactNode;
  if (row.state.kind === 'commissioning') {
    action = <ActionButton label="Commissioning…" subject={subject} disabled pending onClick={() => undefined} />;
  } else if (inFlight) {
    action = (
      <ActionButton
        label="Cancel"
        subject={`enrichment of ${subject}`}
        variant="ghost"
        icon={<X className="mr-1 h-3 w-3" />}
        onClick={() => actions.cancelEnrich(d)}
      />
    );
  } else if (attemptNeedsRetry) {
    action = (
      <ActionButton
        label="Retry"
        subject={`enrichment of ${subject}`}
        icon={<RefreshCw className="mr-1 h-3 w-3" />}
        disabled={busy}
        onClick={() => actions.retryEnrich(d)}
      />
    );
  } else if (!d.enriched) {
    action = (
      <span className="inline-flex items-center gap-1">
        {blocking}
        <ActionButton label="Enrich" subject={subject} disabled={busy} onClick={() => actions.enrich(d)} />
      </span>
    );
  } else if (row.state.kind !== 'ready') {
    action = (
      <ActionButton
        label={validating ? 'Validating…' : 'Validate'}
        subject={subject}
        disabled={busy || validating}
        pending={validating}
        onClick={() => actions.validate(d)}
      />
    );
  } else {
    action = (
      <span className="inline-flex items-center gap-1">
        {blocking}
        <ActionButton
          label="Commission"
          subject={subject}
          variant="default"
          disabled={busy}
          pending={busy}
          onClick={() => actions.commission(d)}
        />
      </span>
    );
  }

  const detailId = `detail-${row.key}`;

  return (
    <>
      <TableRow
        data-state={expanded ? 'open' : 'closed'}
        className={cn('cursor-pointer', OPEN_ROW_CLASS)}
        onClick={onToggleExpand}
      >
        <TableCell className="px-1.5" onClick={stopRowToggle}>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            aria-label={`${expanded ? 'Hide' : 'Show'} details for ${subject}`}
            onClick={onToggleExpand}
          >
            <ChevronRight className={cn('h-4 w-4 transition-transform', expanded && 'rotate-90')} aria-hidden />
          </Button>
        </TableCell>
        <TableCell className={cellClass('bmcMac', 'font-mono text-xs')} onClick={d.bmcMac ? undefined : stopRowToggle}>
          {d.bmcMac || (
            <Input
              value={creds.bmcMac}
              onChange={(e) => setCred(row.key, { bmcMac: formatMacInput(e.target.value) })}
              placeholder="BMC MAC"
              aria-label={`BMC MAC for ${subject}`}
              className="h-8 px-2 text-xs"
            />
          )}
        </TableCell>
        <TableCell className={cellClass('bmcIp', 'font-mono text-xs')}>
          <BmcIpLink ip={d.bmcIp} />
        </TableCell>
        <TableCell className={cellClass('nicMac', 'font-mono text-xs')}>
          {d.nicMac || (d.enriched ? '—' : '')}
        </TableCell>
        <TableCell className={cellClass('serial', 'text-xs')} title={d.serial || undefined}>
          {d.serial || (d.enriched ? '—' : '')}
        </TableCell>
        <TableCell className={cellClass('manufacturer', 'text-xs')} title={d.manufacturer || undefined}>
          {d.manufacturer || (d.enriched ? '—' : '')}
        </TableCell>
        <TableCell className={cellClass('capabilities', 'space-x-1')}>
          {d.hasIpmi && <Badge variant="secondary">IPMI</Badge>}
          {d.hasRedfish && <Badge variant="secondary">Redfish</Badge>}
        </TableCell>
        <TableCell className={cellClass('credentials')} onClick={stopRowToggle}>
          <CredentialsPopover
            subject={subject}
            creds={creds}
            open={credsOpen || prompted}
            onOpenChange={(open) => {
              setCredsOpen(open);
              if (!open && prompted) onDismissPrompt();
            }}
            message={prompted ? prompt.message : undefined}
            onSave={(patch) => setCred(row.key, patch)}
          />
        </TableCell>
        <TableCell className={cellClass('status', 'whitespace-normal')}>
          <OnboardingStatusCell state={row.state} now={now} />
        </TableCell>
        <TableCell className={cellClass('actions', 'space-x-1 whitespace-nowrap')} onClick={stopRowToggle}>
          {action}
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow id={detailId} className="bg-hover-bg/40 [tbody_&]:hover:bg-hover-bg/40">
          <TableCell colSpan={detailColSpan} className="px-4 py-4 whitespace-normal">
            <div className="space-y-4">
              <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">NIC MAC</dt>
                  <dd className="font-mono">{d.nicMac || '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Serial</dt>
                  <dd>{d.serial || '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Manufacturer</dt>
                  <dd>{d.manufacturer || '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Capabilities</dt>
                  <dd className="space-x-1">
                    {d.hasIpmi && <Badge variant="secondary">IPMI</Badge>}
                    {d.hasRedfish && <Badge variant="secondary">Redfish</Badge>}
                    {!d.hasIpmi && !d.hasRedfish && '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">NIC IP from discovery</dt>
                  <dd className="font-mono">{d.nicIp || '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Board serial</dt>
                  <dd>{d.boardSerial || '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Chassis serial</dt>
                  <dd>{d.chassisSerial || '—'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    <label htmlFor={`nic-ip-${row.key}`}>NIC IP override for commissioning</label>
                  </dt>
                  <dd>
                    <Input
                      id={`nic-ip-${row.key}`}
                      value={creds.osIp}
                      onChange={(e) => setCred(row.key, { osIp: e.target.value })}
                      placeholder={d.nicIp || 'optional'}
                      className="h-8 w-40"
                    />
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    <label htmlFor={`live-os-${row.key}`}>Live OS</label>
                  </dt>
                  <dd>
                    <Select
                      value={creds.liveOs}
                      onValueChange={(value) => setCred(row.key, { liveOs: LiveOsChoiceSchema.parse(value) })}
                    >
                      <SelectTrigger
                        id={`live-os-${row.key}`}
                        aria-describedby={`live-os-help-${row.key}`}
                        title={liveOsText}
                        className="h-8 w-full max-w-md"
                      >
                        {/* the trigger clamps a span child to one line; bare text wraps out of the h-8 box */}
                        <span>{liveOsText}</span>
                      </SelectTrigger>
                      <SelectContent>
                        {liveOsChoices(zoneLiveOs).map((choice) => (
                          <SelectItem key={choice} value={choice}>
                            {liveOsLabel(choice, zoneLiveOs)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p id={`live-os-help-${row.key}`} className="text-muted-foreground mt-1">
                      Light for a simulated machine, full for real hardware
                    </p>
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    <label htmlFor={`ipxe-target-${row.key}`}>iPXE boot target</label>
                  </dt>
                  <dd>
                    <Select
                      value={creds.ipxeBuildTarget}
                      onValueChange={(value) =>
                        setCred(row.key, { ipxeBuildTarget: IpxeTargetChoiceSchema.parse(value) })
                      }
                    >
                      <SelectTrigger
                        id={`ipxe-target-${row.key}`}
                        aria-describedby={`ipxe-target-help-${row.key}`}
                        className="h-8 w-48"
                      >
                        <span>{ipxeTargetText}</span>
                      </SelectTrigger>
                      <SelectContent>
                        {IPXE_TARGET_CHOICES.map((choice) => (
                          <SelectItem key={choice.value} value={choice.value}>
                            {choice.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p id={`ipxe-target-help-${row.key}`} className="text-muted-foreground mt-1">
                      Try SNP when the box stalls at &ldquo;initialising devices&rdquo;
                    </p>
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    <label htmlFor={`boot-device-${row.key}`}>Boot device</label>
                  </dt>
                  <dd>
                    <Select
                      value={creds.bootDevice}
                      onValueChange={(value) => setCred(row.key, { bootDevice: BootDeviceChoiceSchema.parse(value) })}
                    >
                      <SelectTrigger
                        id={`boot-device-${row.key}`}
                        aria-describedby={`boot-device-help-${row.key}`}
                        className="h-8 w-48"
                      >
                        <span>{BOOT_DEVICE_LABELS[creds.bootDevice]}</span>
                      </SelectTrigger>
                      <SelectContent>
                        {BootDeviceChoiceSchema.options.map((choice) => (
                          <SelectItem key={choice} value={choice}>
                            {BOOT_DEVICE_LABELS[choice]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p id={`boot-device-help-${row.key}`} className="text-muted-foreground mt-1">
                      Virtual CD boots the ISO mapped through the BMC on every lifecycle reboot
                    </p>
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    <label htmlFor={`purge-ttys-${row.key}`}>Serial console option in kernel</label>
                  </dt>
                  <dd>
                    <Switch
                      id={`purge-ttys-${row.key}`}
                      aria-describedby={`purge-ttys-help-${row.key}`}
                      checked={!creds.purgeTtys}
                      onCheckedChange={(checked) => setCred(row.key, { purgeTtys: !checked })}
                    />
                    <p id={`purge-ttys-help-${row.key}`} className="text-muted-foreground mt-1">
                      Turn off if the serial port hangs during the live boot
                    </p>
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    <label htmlFor={`name-prefix-${row.key}`}>Internal name prefix</label>
                  </dt>
                  <dd>
                    <Select
                      value={creds.internalNamePrefix}
                      onValueChange={(value) =>
                        setCred(row.key, {
                          internalNamePrefix: DeviceCredentialsSchema.shape.internalNamePrefix.parse(value),
                        })
                      }
                    >
                      <SelectTrigger id={`name-prefix-${row.key}`} className="h-8 w-48">
                        <span>{creds.internalNamePrefix}</span>
                      </SelectTrigger>
                      <SelectContent>
                        {DEVICE_NAME_PREFIXES.Server.map((prefix) => (
                          <SelectItem key={prefix} value={prefix}>
                            {prefix}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </dd>
                </div>
              </dl>
              {row.attemptId !== null && (
                <OnboardingAttemptPanel
                  zoneId={zoneId}
                  jobId={row.attemptId}
                  candidateMacs={d.nicMac ? [d.nicMac] : []}
                  findings={findings}
                  bmcIp={d.bmcIp || null}
                  enriched={d.enrichmentRead === 'ok' ? d.enriched : undefined}
                />
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function ProgressRow({
  row,
  now,
  savedCreds,
  manufacturer,
  actions,
}: {
  row: Extract<UnifiedRow, { kind: 'progress' }>;
  now: number;
  savedCreds: boolean;
  manufacturer: string;
  actions: ProgressActions;
}) {
  const { item, status } = row;
  const subject = item.bmcIp || item.bmcMac || 'device';
  const [dialogOpen, setDialogOpen] = useState(false);
  const phases = useMemo(() => buildPhases(item, status), [item, status]);

  return (
    <TableRow data-state={dialogOpen ? 'open' : 'closed'} className={OPEN_ROW_CLASS}>
      <TableCell className="px-1.5">
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6"
          aria-haspopup="dialog"
          aria-label={`Show commissioning step detail for ${subject}`}
          onClick={() => setDialogOpen(true)}
        >
          <Maximize2 className="h-3.5 w-3.5" aria-hidden />
        </Button>
        <StepDetailDialog
          item={item}
          status={status}
          now={now}
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          onRetryStep={() => actions.retryStep(item.deviceId)}
        />
      </TableCell>
      <TableCell className={cellClass('bmcMac', 'font-mono text-xs')}>{item.bmcMac || '—'}</TableCell>
      <TableCell className={cellClass('bmcIp', 'font-mono text-xs')}>
        <BmcIpLink ip={item.bmcIp} />
      </TableCell>
      <TableCell className={cellClass('nicMac', 'font-mono text-xs')}>{item.nicMac || '—'}</TableCell>
      <TableCell className={cellClass('serial', 'text-xs')} title={item.serial ?? undefined}>
        {item.serial || '—'}
      </TableCell>
      <TableCell className={cellClass('manufacturer', 'text-xs')} title={manufacturer || undefined}>
        {manufacturer || '—'}
      </TableCell>
      <TableCell className={cellClass('capabilities', 'space-x-1')}>
        <Badge variant="secondary">IPMI</Badge>
        <Badge variant="secondary">Redfish</Badge>
      </TableCell>
      <TableCell className={cellClass('credentials', 'text-xs')}>
        {savedCreds ? (
          <span className="inline-flex items-center gap-1">
            Saved <Check className="h-3 w-3" aria-hidden />
          </span>
        ) : (
          '—'
        )}
      </TableCell>
      <TableCell className={cellClass('status', 'whitespace-normal')}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1.5 py-1" aria-hidden>
            {phases.map((p) => (
              <RadialProgress
                key={p.key}
                fraction={phaseFraction(p.progressSteps)}
                status={getPhaseStatus(p.progressSteps)}
              />
            ))}
          </span>
          <OnboardingStatusCell
            state={row.state}
            attempt={item.cancelledAttempts > 0 ? item.cancelledAttempts + 1 : undefined}
            now={now}
          />
        </div>
      </TableCell>
      <TableCell className={cellClass('actions', 'space-x-1 whitespace-nowrap')}>
        {status === 'Done' ? (
          <ActionButton
            label="Acknowledge"
            subject={subject}
            variant="default"
            icon={<Check className="mr-1 h-3 w-3" />}
            onClick={() => actions.acknowledge(item.deviceId)}
          />
        ) : (
          <>
            {status === 'Failed' && (
              <ActionButton
                label="Retry"
                subject={`commissioning of ${subject}`}
                variant="default"
                icon={<RefreshCw className="mr-1 h-3 w-3" />}
                onClick={() => actions.retry(item.deviceId)}
              />
            )}
            <ActionButton
              label="Cancel"
              subject={`commissioning of ${subject}`}
              icon={<X className="mr-1 h-3 w-3" />}
              onClick={() => actions.cancel(item.deviceId)}
            />
          </>
        )}
      </TableCell>
    </TableRow>
  );
}

export function DevicesTable({
  zoneId,
  rows,
  totalRows,
  scanEmptyLines,
  now,
  findings,
  blockingCode,
  getCreds,
  setCred,
  credsPrompt,
  onDismissCredsPrompt,
  validatingKeys,
  manufacturerByIdentity,
  isExpanded,
  onToggleExpand,
  scannedActions,
  progressActions,
  committingKeys,
}: {
  zoneId: string;
  /** The rows after the stage chip and the filters; `totalRows` is the count before them. */
  rows: UnifiedRow[];
  totalRows: number;
  /** Why the last scan left the table empty, one line per subnet; shown only when there is no row at all. */
  scanEmptyLines: string[];
  now: number;
  findings: BootReadinessFinding[];
  blockingCode: BootCode | null;
  getCreds: (key: string) => DeviceCredentials;
  setCred: (key: string, patch: Partial<DeviceCredentials>) => void;
  credsPrompt: CredentialsPrompt | null;
  onDismissCredsPrompt: () => void;
  validatingKeys: Set<string>;
  manufacturerByIdentity: Record<string, string>;
  isExpanded: (row: UnifiedRow) => boolean;
  onToggleExpand: (row: UnifiedRow) => void;
  scannedActions: ScannedActions;
  progressActions: ProgressActions;
  committingKeys: Set<string>;
}) {
  const [sort, setSort] = useState<{ col: SortCol; dir: SortDir } | null>(null);

  // a span over the columns the tiers hide adds phantom columns, so the full-width cells span only the visible ones
  const tableRef = useRef<HTMLTableElement>(null);
  const [visibleColumnCount, setVisibleColumnCount] = useState(COLUMN_COUNT);
  useEffect(() => {
    const container = tableRef.current?.parentElement;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const rootFontPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const observer = new ResizeObserver(([entry]) => {
      if (entry === undefined) return;
      const widthRem = entry.contentRect.width / rootFontPx;
      setVisibleColumnCount(COMMISSION_COLUMNS.filter((col) => col.minWidth <= widthRem).length + 1);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const toggleSort = (col: SortCol) =>
    setSort((prev) => {
      if (!prev || prev.col !== col) return { col, dir: 'asc' };
      if (prev.dir === 'asc') return { col, dir: 'desc' };
      return null;
    });

  const sortedRows = useMemo(() => {
    if (!sort) return rows;
    return [...rows].sort((a, b) =>
      compareSortCell(sort.col, sort.dir, rowSortValue(a, sort.col, now), rowSortValue(b, sort.col, now)),
    );
  }, [rows, sort, now]);

  return (
    <TooltipProvider>
      <Table ref={tableRef} containerClassName="@container" className="min-w-xl">
        <colgroup>
          <col className="w-9" />
          {COMMISSION_COLUMNS.map((col) => (
            <col key={col.id} className={colClass(col.id)} />
          ))}
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead className="px-1.5" />
            {COMMISSION_COLUMNS.map((col) => (
              <TableHead key={col.id} className={cellClass(col.id)}>
                {col.key !== null ? (
                  <button
                    type="button"
                    className="hover:text-accent/80 inline-flex items-center gap-1 uppercase"
                    aria-label={`Sort by ${col.label}`}
                    onClick={() => toggleSort(col.key)}
                  >
                    {col.label}
                    {sort?.col === col.key ? (
                      sort.dir === 'asc' ? (
                        <ArrowUp className="h-3 w-3" />
                      ) : (
                        <ArrowDown className="h-3 w-3" />
                      )
                    ) : (
                      <ArrowUpDown className="h-3 w-3 opacity-40" />
                    )}
                  </button>
                ) : (
                  col.label
                )}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sortedRows.length === 0 ? (
            <TableRow>
              <TableCell colSpan={visibleColumnCount} className="py-8 text-center whitespace-normal">
                {totalRows === 0 && scanEmptyLines.length > 0 ? (
                  scanEmptyLines.map((line) => (
                    <p key={line} className="text-muted-foreground text-sm">
                      {line}
                    </p>
                  ))
                ) : (
                  <p className="text-muted-foreground text-sm">
                    {totalRows === 0 ? 'No devices discovered.' : 'No devices match the active filters.'}
                  </p>
                )}
              </TableCell>
            </TableRow>
          ) : (
            sortedRows.map((row) =>
              row.kind === 'scanned' ? (
                <ScannedRow
                  key={row.key}
                  row={row}
                  zoneId={zoneId}
                  now={now}
                  findings={findings}
                  blockingCode={blockingCode}
                  creds={getCreds(row.key)}
                  setCred={setCred}
                  prompt={credsPrompt}
                  onDismissPrompt={onDismissCredsPrompt}
                  validating={validatingKeys.has(row.key)}
                  expanded={isExpanded(row)}
                  onToggleExpand={() => onToggleExpand(row)}
                  detailColSpan={visibleColumnCount}
                  actions={scannedActions}
                  busy={committingKeys.has(row.key)}
                />
              ) : (
                <ProgressRow
                  key={row.key}
                  row={row}
                  now={now}
                  savedCreds={[row.item.bmcMac, row.item.nicMac, row.item.bmcIp].some(
                    (k) => k !== null && k !== '' && hasCredentials(getCreds(k)),
                  )}
                  manufacturer={manufacturerByIdentity[identityKey(row.item.bmcMac, row.item.bmcIp)] ?? ''}
                  actions={progressActions}
                />
              ),
            )
          )}
        </TableBody>
      </Table>
    </TooltipProvider>
  );
}
