import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Filter, Sheet } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import type {
  CommissioningActionResponse,
  CommissioningDeviceInput,
  CommissioningProgressItem,
  ScannedDevice,
} from '@repo/api-client';

import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@repo/ui/components/dropdown-menu';

import { cn } from '@repo/ui/utils';
import { BOOT_CODE, bootCodeSpec, unwrapErrorMessage } from '@repo/utils';
import { z } from 'zod';

import { attemptState, type OnboardingState } from '../../hooks/onboarding-attempt';
import { diagnosticsKeys, useDiagnosticsApi } from '../../hooks/use-diagnostics-api';
import { OnboardingAttemptPanel } from '../onboarding-attempt-panel';
import { useNow } from '../saga-step-timeline';
import { ServerCommissionIcon } from '../server-commission-icon';
import { ZoneBootReadinessCard } from '../zone-boot-readiness-card';
import { commissioningKeys, useCommissioningApi } from './commissioning-api';
import { hasCredentials } from './credentials-popover';
import { DevicesTable, type CredentialsPrompt } from './devices-table';
import {
  buildScanBody,
  CapabilitiesByKeySchema,
  commissionPayload,
  CredentialsByKeySchema,
  deriveCommissioningStatus,
  deviceKey,
  effectiveSubnetSelection,
  EMPTY_CREDS,
  emptyScanLines,
  identityKey,
  isActiveStatus,
  liveOsOverride,
  matchedProgressItem,
  mergeDevices,
  pluralize,
  readStored,
  ScansSchema,
  SECONDARY_FILTER_IDS,
  SECONDARY_FILTERS,
  storageFor,
  StringByKeySchema,
  toggleSubnet,
  upsertDevice,
  writeStored,
  type DeviceCredentials,
  type SecondaryFilterId,
} from './model';
import {
  commissionRowState,
  countByStage,
  isAttemptInFlight,
  PENDING_COMMISSION_STATE,
  scannedRowState,
  stageOf,
  type UnifiedRow,
} from './row-state';
import { ScanPanel } from './scan-panel';
import { parseFilterList, serializeFilterList, type CommissionSearch, type StageId } from './search';
import { StageStrip } from './stage-strip';
import { TabularPasteDialog } from './tabular-paste-dialog';
import { useCommissionProgress } from './use-commission-progress';
import { useEnrichAttempts, useZoneReadinessFindings } from './use-enrich-attempts';
import { useScan } from './use-scan';

// older sessions stored the validated keys as a list; they read as validated now
const ValidatedSchema = z.union([StringByKeySchema, z.array(z.string())]);
function validatedRecord(stored: z.infer<typeof ValidatedSchema>, nowIso: string): Record<string, string> {
  return Array.isArray(stored) ? Object.fromEntries(stored.map((key) => [key, nowIso])) : stored;
}

export function CommissionPage({
  zoneId,
  search,
  setSearch,
}: {
  zoneId: string;
  search: CommissionSearch;
  setSearch: (patch: Partial<CommissionSearch>) => void;
}) {
  const queryClient = useQueryClient();
  const api = useCommissioningApi();
  const { hrefs } = useDiagnosticsApi();

  const local = storageFor('local');
  const session = storageFor('session');
  const scansKey = `commissioning:scans:${zoneId}`;
  const credsKey = `commissioning:creds:${zoneId}`;
  const validatedKey = `commissioning:validated:${zoneId}`;
  const scannedKey = `commissioning:scanned:${zoneId}`;
  const scannedAtKey = `commissioning:scanned-at:${zoneId}`;
  const warningKey = `commissioning:warning:${zoneId}`;
  const manufacturerKey = `commissioning:manufacturers:${zoneId}`;
  const capabilitiesKey = `commissioning:capabilities:${zoneId}`;

  // credentials live in sessionStorage now and the enrich state comes from the server; older browsers still hold these
  useEffect(() => {
    for (const key of [credsKey, `commissioning:enrich-plans:${zoneId}`, `commissioning:enrich-started:${zoneId}`]) {
      local?.removeItem(key);
    }
  }, [local, credsKey, zoneId]);

  const [loadedAt] = useState(() => new Date().toISOString());
  const [devices, setDevices] = useState<ScannedDevice[]>(() => readStored(local, scansKey, ScansSchema, []));
  const [credsByKey, setCredsByKey] = useState<Record<string, DeviceCredentials>>(() =>
    readStored(session, credsKey, CredentialsByKeySchema, {}),
  );
  const [validatedAtByKey, setValidatedAtByKey] = useState<Record<string, string>>(() =>
    validatedRecord(readStored(local, validatedKey, ValidatedSchema, {}), loadedAt),
  );
  const [validatingKeys, setValidatingKeys] = useState<Set<string>>(new Set());
  const [startingKeys, setStartingKeys] = useState<Set<string>>(new Set());
  const [committingKeys, setCommittingKeys] = useState<Set<string>>(new Set());
  const [commissionedKeys, setCommissionedKeys] = useState<Set<string>>(new Set());
  const [acknowledgedIds, setAcknowledgedIds] = useState<Set<string>>(new Set());
  const [credsPrompt, setCredsPrompt] = useState<CredentialsPrompt | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [manufacturerByIdentity, setManufacturerByIdentity] = useState<Record<string, string>>(() =>
    readStored(local, manufacturerKey, StringByKeySchema, {}),
  );
  const [capabilitiesByIdentity, setCapabilitiesByIdentity] = useState<
    Record<string, { hasIpmi: boolean; hasRedfish: boolean }>
  >(() => readStored(local, capabilitiesKey, CapabilitiesByKeySchema, {}));

  const [customSubnet, setCustomSubnet] = useState('');
  const [selectedSubnets, setSelectedSubnets] = useState<string[] | null>(null);

  const addManagementSubnetFn = api.addManagementSubnet;
  const createPrefixMutation = useMutation({
    mutationFn: (prefix: string) =>
      addManagementSubnetFn === undefined
        ? Promise.reject(new Error('Unsupported'))
        : addManagementSubnetFn(zoneId, prefix),
  });
  const managementSubnetsQuery = useQuery({
    queryKey: commissioningKeys.managementSubnets(zoneId),
    queryFn: () => api.managementSubnets(zoneId),
  });
  const managementSubnets = useMemo(() => managementSubnetsQuery.data?.subnets ?? [], [managementSubnetsQuery.data]);
  const commissionMutation = useMutation({
    mutationFn: (devices: CommissioningDeviceInput[]) => api.commission(zoneId, devices),
  });

  useEffect(() => writeStored(local, scansKey, devices), [local, scansKey, devices]);
  useEffect(() => writeStored(session, credsKey, credsByKey), [session, credsKey, credsByKey]);
  useEffect(() => writeStored(local, validatedKey, validatedAtByKey), [local, validatedKey, validatedAtByKey]);
  useEffect(
    () => writeStored(local, manufacturerKey, manufacturerByIdentity),
    [local, manufacturerKey, manufacturerByIdentity],
  );
  useEffect(
    () => writeStored(local, capabilitiesKey, capabilitiesByIdentity),
    [local, capabilitiesKey, capabilitiesByIdentity],
  );

  const {
    run,
    progress,
    summary,
    scanError,
    scanWarning,
    scanDone,
    scanInProgress,
    scannedAt,
    runScan,
    rescanSubnet,
    abandonScan,
  } = useScan({
    zoneId,
    warningKey,
    scannedKey,
    scannedAtKey,
    setDevices,
  });

  const scanSubnets = effectiveSubnetSelection(selectedSubnets, managementSubnets);

  const startSelectedScan = useCallback(() => {
    runScan(buildScanBody(scanSubnets, managementSubnets));
  }, [scanSubnets, managementSubnets, runScan]);

  const addManagementSubnet = useCallback(async () => {
    const subnet = customSubnet.trim();
    if (!subnet) return;
    try {
      const { prefix } = await createPrefixMutation.mutateAsync(subnet);
      toast.success(`Added management subnet ${prefix}`);
      setCustomSubnet('');
      setSelectedSubnets((prev) => (prev === null || prev.includes(prefix) ? prev : [...prev, prefix]));
      void queryClient.invalidateQueries({ queryKey: commissioningKeys.managementSubnets(zoneId) });
    } catch {
      // Surfaced by the global mutation error toast (see main.tsx).
    }
  }, [customSubnet, zoneId, createPrefixMutation, queryClient]);

  const scanDisabledReason =
    managementSubnets.length === 0
      ? 'Add a management subnet first'
      : scanSubnets.length === 0
        ? 'Select at least one subnet to scan'
        : undefined;

  const { progressItems, refetchProgress } = useCommissionProgress(zoneId);
  const attempts = useEnrichAttempts(zoneId);
  const findings = useZoneReadinessFindings(zoneId);
  const blockingCode = findings.find((finding) => finding.severity === 'error')?.code ?? null;

  const live =
    attempts.anyOpen ||
    startingKeys.size > 0 ||
    progressItems.some((item) => isActiveStatus(deriveCommissioningStatus(item, Date.now())));
  const now = useNow(live);

  const getCreds = useCallback((key: string): DeviceCredentials => credsByKey[key] ?? EMPTY_CREDS, [credsByKey]);
  const setCred = useCallback((key: string, patch: Partial<DeviceCredentials>) => {
    setCredsByKey((prev) => ({ ...prev, [key]: { ...EMPTY_CREDS, ...prev[key], ...patch } }));
    setValidatedAtByKey((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _removed, ...rest } = prev;
      return rest;
    });
  }, []);
  const setValidatedAt = useCallback((key: string, at: string | null) => {
    setValidatedAtByKey((prev) => {
      if (at === null) {
        if (!(key in prev)) return prev;
        const { [key]: _removed, ...rest } = prev;
        return rest;
      }
      return prev[key] === at ? prev : { ...prev, [key]: at };
    });
  }, []);

  useEffect(() => {
    setManufacturerByIdentity((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const d of devices) {
        if (!d.manufacturer) continue;
        const id = identityKey(d.bmcMac || getCreds(deviceKey(d)).bmcMac, d.bmcIp);
        if (id && next[id] !== d.manufacturer) {
          next[id] = d.manufacturer;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [devices, getCreds]);

  useEffect(() => {
    setCapabilitiesByIdentity((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const d of devices) {
        const id = identityKey(d.bmcMac || getCreds(deviceKey(d)).bmcMac, d.bmcIp);
        if (!id) continue;
        const existing = next[id];
        if (!existing || existing.hasIpmi !== d.hasIpmi || existing.hasRedfish !== d.hasRedfish) {
          next[id] = { hasIpmi: d.hasIpmi, hasRedfish: d.hasRedfish };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [devices, getCreds]);

  // a bmc mac the operator entered counts as the scan's own, so a row that knew only its ip still pairs by mac
  const progressByKey = useMemo(() => {
    const paired = new Map<string, CommissioningProgressItem>();
    for (const d of devices) {
      const key = deviceKey(d);
      const item = matchedProgressItem({ bmcMac: d.bmcMac || getCreds(key).bmcMac, bmcIp: d.bmcIp }, progressItems);
      if (item !== undefined) paired.set(key, item);
    }
    return paired;
  }, [devices, getCreds, progressItems]);
  const scannedDevices = useMemo(
    () => devices.filter((d) => !progressByKey.has(deviceKey(d))),
    [devices, progressByKey],
  );

  // the pending mark ends when the hub reports progress, so a later cancel or rescan shows the device as scanned again
  useEffect(() => {
    setCommissionedKeys((prev) => {
      const arrived = [...progressByKey.keys()].filter((key) => prev.has(key));
      if (arrived.length === 0) return prev;
      const next = new Set(prev);
      for (const key of arrived) next.delete(key);
      return next;
    });
  }, [progressByKey, commissionedKeys]);

  const { rows, attemptStateById } = useMemo(() => {
    const states = new Map<string, { state: OnboardingState; device: ScannedDevice }>();
    const progressRow = (item: CommissioningProgressItem): UnifiedRow => {
      const status = deriveCommissioningStatus(item, now);
      return { kind: 'progress', key: item.deviceId, item, status, state: commissionRowState(item, status) };
    };
    // a commissioned device turns into its progress row where it stands, and an acknowledged one leaves at the click
    const placed = new Set<string>();
    const inPlace: UnifiedRow[] = devices.flatMap((device): UnifiedRow[] => {
      const item = progressByKey.get(deviceKey(device));
      if (item !== undefined) {
        if (placed.has(item.deviceId)) return [];
        placed.add(item.deviceId);
        return acknowledgedIds.has(item.deviceId) ? [] : [progressRow(item)];
      }
      const key = deviceKey(device);
      const attempt = attempts.attemptFor(key);
      let state: OnboardingState | null = null;
      if (attempt !== null) {
        state = attemptState({
          job: attempt.job,
          events: attempt.events,
          findings,
          now,
          enriched: device.enrichmentRead === 'ok' ? device.enriched : null,
          unreadablePolls: attempts.unreadablePolls,
        });
        states.set(attempt.jobId, { state, device });
      } else if (startingKeys.has(key)) {
        state = { kind: 'starting' };
      }
      return [
        {
          kind: 'scanned',
          key,
          device,
          attemptId: attempt?.jobId ?? null,
          state: commissionedKeys.has(key)
            ? PENDING_COMMISSION_STATE
            : scannedRowState({
                device,
                attempt: state,
                attemptEndedAt: attempt?.job?.completedAt ?? null,
                validatedAt: validatedAtByKey[key] ?? null,
                scannedAt: scannedAt ?? loadedAt,
              }),
        },
      ];
    });
    const rest = progressItems
      .filter((item) => !placed.has(item.deviceId) && !acknowledgedIds.has(item.deviceId))
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .map(progressRow);
    return { rows: [...inPlace, ...rest], attemptStateById: states };
  }, [
    devices,
    progressByKey,
    progressItems,
    acknowledgedIds,
    commissionedKeys,
    attempts,
    findings,
    now,
    startingKeys,
    validatedAtByKey,
    scannedAt,
    loadedAt,
  ]);

  const openAttempt = useCallback((jobId: string) => setSearch({ attempt: jobId }), [setSearch]);

  // toasts follow a transition seen in this session: an attempt that loads already settled says nothing
  const attemptInFlight = useRef(new Map<string, boolean>());
  // the cancel call already toasted its own answer, so the stop it caused says nothing more
  const cancelledJobIds = useRef(new Set<string>());
  useEffect(() => {
    for (const [jobId, { state, device }] of attemptStateById) {
      const inFlight = isAttemptInFlight(state);
      const wasInFlight = attemptInFlight.current.get(jobId);
      attemptInFlight.current.set(jobId, inFlight);
      if (wasInFlight !== true || inFlight) continue;
      const details = { label: 'Show details', onClick: () => openAttempt(jobId) };
      switch (state.kind) {
        case 'succeeded':
          if (state.warning === null) {
            toast.success(`Discovery facts arrived for ${device.bmcIp}`);
            if (search.attempt === jobId) setSearch({ attempt: undefined });
          } else {
            toast.warning(
              `Discovery facts arrived for ${device.bmcIp}. The live OS did not reach the zone controller: ${state.warning.code}`,
              { action: details },
            );
          }
          break;
        case 'failed':
          toast.error(
            `Enrichment failed: ${state.code === null ? state.message : `${state.code} ${bootCodeSpec(state.code).title}`}`,
            { action: details },
          );
          break;
        case 'gaveUp':
          toast.error(
            `Enrichment failed: ${BOOT_CODE.imageDownloadFailed} ${bootCodeSpec(BOOT_CODE.imageDownloadFailed).title}`,
            {
              action: details,
            },
          );
          break;
        case 'stopped':
          if (!cancelledJobIds.current.has(jobId)) toast.warning(state.message, { action: details });
          break;
        case 'unknown':
          break;
      }
    }
  }, [attemptStateById, openAttempt, search.attempt, setSearch]);

  // the job settling says the saga ended; the facts themselves come from the pending store, read once per settled job
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const refreshedJobs = useRef(new Set<string>());
  const settledJobIds = useMemo(
    () =>
      [...attempts.byJobId.values()]
        .filter((attempt) => attempt.job !== null && attempt.job.completedAt !== null)
        .map((attempt) => attempt.jobId)
        .sort()
        .join(','),
    [attempts.byJobId],
  );
  useEffect(() => {
    const fresh = settledJobIds.split(',').filter((id) => id !== '' && !refreshedJobs.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) refreshedJobs.current.add(id);
    const targets = devicesRef.current.filter((d) => !d.enriched);
    if (targets.length === 0) return;
    api
      .refreshEnrichment(zoneId, targets)
      .then((res) => setDevices((prev) => mergeDevices(prev, res.devices)))
      .catch((err: unknown) => console.error('[commission] enrichment refresh failed:', err));
  }, [settledJobIds, zoneId, api]);

  const buildPayload = useCallback((d: ScannedDevice) => commissionPayload(d, getCreds(deviceKey(d))), [getCreds]);

  const requireCreds = (key: string, action: string): DeviceCredentials | null => {
    const c = getCreds(key);
    if (hasCredentials(c)) return c;
    setCredsPrompt({ key, message: `Enter BMC username and password before ${action}` });
    return null;
  };

  const handleEnrich = async (d: ScannedDevice) => {
    const key = deviceKey(d);
    const c = requireCreds(key, 'enriching');
    if (c === null) return;
    setStartingKeys((prev) => new Set(prev).add(key));
    try {
      const res = await api.enrich(zoneId, {
        bmcIp: d.bmcIp,
        bmcUsername: c.bmcUsername,
        bmcPassword: c.bmcPassword,
        liveOs: liveOsOverride(c),
      });
      const jobId = res.planId;
      attempts.start(key, jobId);
      void queryClient.invalidateQueries({ queryKey: diagnosticsKeys.zoneAttempts(zoneId) });
      toast.success('Enrichment started — the device will reboot into discovery', {
        action: { label: 'Show progress', onClick: () => openAttempt(jobId) },
      });
    } catch (err) {
      toast.error(unwrapErrorMessage(err, 'Failed to start enrichment'));
    } finally {
      setStartingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleCancelEnrich = async (d: ScannedDevice) => {
    const attempt = attempts.attemptFor(deviceKey(d));
    if (attempt === null) return;
    cancelledJobIds.current.add(attempt.jobId);
    try {
      const res = await api.cancelEnrichment(zoneId, attempt.jobId);
      toast[res.success ? 'success' : 'error'](res.message);
    } catch (err) {
      toast.error(unwrapErrorMessage(err, 'Failed to cancel enrichment'));
    }
    void queryClient.invalidateQueries({ queryKey: diagnosticsKeys.zoneAttempts(zoneId) });
    void queryClient.invalidateQueries({ queryKey: diagnosticsKeys.jobEvents(attempt.jobId) });
  };

  const handleValidate = async (d: ScannedDevice) => {
    const key = deviceKey(d);
    if (requireCreds(key, 'validating') === null) return;
    setValidatingKeys((prev) => new Set(prev).add(key));
    try {
      const res = await api.validate(zoneId, [buildPayload(d)]);
      if (res.successfulTests > 0) {
        toast.success('Validation passed — device is ready to commission');
        setValidatedAt(key, new Date().toISOString());
      } else {
        toast.error(res.ipmiTestResults[0]?.message ?? 'Validation failed');
      }
    } catch (err) {
      toast.error(unwrapErrorMessage(err, 'Validation failed'));
    } finally {
      setValidatingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleCommission = async (d: ScannedDevice) => {
    const key = deviceKey(d);
    if (requireCreds(key, 'commissioning') === null) return;
    setCommittingKeys((prev) => new Set(prev).add(key));
    try {
      const res = await commissionMutation.mutateAsync([buildPayload(d)]);
      if (res.success) {
        toast.success(res.message);
        setCommissionedKeys((prev) => new Set(prev).add(key));
        // if the hub drops the device unseen, the row must not come back ready to commission again
        setValidatedAt(key, null);
        refetchProgress();
      } else {
        toast.error(res.failedDevices?.[0]?.error ?? res.message);
      }
    } catch {
      // Surfaced by the global mutation error toast (see main.tsx).
    } finally {
      setCommittingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const findSavedCreds = (item: { bmcMac: string | null; nicMac: string | null; bmcIp: string | null }) =>
    [item.bmcMac, item.nicMac, item.bmcIp]
      .map((k) => (k ? getCreds(k) : null))
      .find((c) => c !== null && (c.bmcUsername || c.bmcPassword)) ?? null;

  const runProgressAction = async (
    fallback: string,
    call: () => Promise<CommissioningActionResponse>,
    onSuccess?: () => void,
    successAction?: { label: string; onClick: () => void },
  ) => {
    let succeeded = false;
    try {
      const res = await call();
      if (!res.success) toast.error(res.message);
      else if (successAction === undefined) toast.success(res.message);
      else toast.success(res.message, { action: successAction });
      succeeded = res.success;
      if (res.success) onSuccess?.();
    } catch (err) {
      toast.error(unwrapErrorMessage(err, fallback));
    }
    refetchProgress();
    return succeeded;
  };

  const progressActions = {
    acknowledge: async (deviceId: string) => {
      setAcknowledgedIds((prev) => new Set(prev).add(deviceId));
      const item = progressItems.find((p) => p.deviceId === deviceId);
      const acknowledged = await runProgressAction(
        'Failed to acknowledge',
        () => api.acknowledge(zoneId, deviceId),
        () => {
          if (!item) return;
          const keys = new Set(
            [...progressByKey].filter(([, paired]) => paired.deviceId === deviceId).map(([key]) => key),
          );
          setDevices((prev) => prev.filter((d) => !keys.has(deviceKey(d))));
          for (const key of keys) setValidatedAt(key, null);
        },
        { label: 'Open server', onClick: () => window.open(hrefs.server(deviceId), '_blank', 'noopener') },
      );
      if (acknowledged) return;
      setAcknowledgedIds((prev) => {
        const next = new Set(prev);
        next.delete(deviceId);
        return next;
      });
    },
    cancel: (deviceId: string) => {
      const item = progressItems.find((p) => p.deviceId === deviceId);
      return runProgressAction(
        'Failed to cancel',
        () => api.cancel(zoneId, deviceId),
        () => {
          if (!item) return;
          const caps = capabilitiesByIdentity[identityKey(item.bmcMac, item.bmcIp)];
          const restored: ScannedDevice = {
            id: null,
            bmcMac: item.bmcMac ?? '',
            bmcIp: item.bmcIp ?? '',
            nicMac: item.nicMac ?? '',
            nicIp: item.nicIp ?? '',
            hasIpmi: caps?.hasIpmi ?? false,
            hasRedfish: caps?.hasRedfish ?? false,
            serial: item.serial ?? '',
            boardSerial: '',
            chassisSerial: '',
            manufacturer: manufacturerByIdentity[identityKey(item.bmcMac, item.bmcIp)] ?? '',
            enriched: true,
            enrichmentRead: 'unavailable',
            commissioningStatus: 'Detected',
          };
          const key = deviceKey(restored);
          const creds = findSavedCreds(item);
          if (creds) setCred(key, creds);
          setDevices((prev) => upsertDevice(prev, restored));
          setValidatedAt(key, new Date().toISOString());
        },
      );
    },
    retry: async (deviceId: string) => {
      const item = progressItems.find((p) => p.deviceId === deviceId);
      if (!item) return;
      const creds = findSavedCreds(item);
      if (!creds?.bmcUsername || !creds?.bmcPassword) {
        toast.error('No saved BMC credentials for this device — Cancel and commission it again.');
        return;
      }
      const bmcMac = item.bmcMac || creds.bmcMac;
      if (!bmcMac) {
        toast.error('No BMC MAC for this device — Cancel and re-scan before commissioning again.');
        return;
      }
      await runProgressAction('Failed to retry', () =>
        api.retry(zoneId, deviceId, commissionPayload(item, { ...creds, bmcMac })),
      );
    },
    retryStep: (deviceId: string) => runProgressAction('Failed to retry step', () => api.retryStep(zoneId, deviceId)),
  };

  const counts = useMemo(() => countByStage(rows), [rows]);
  const activeFilters = parseFilterList(search.filter);
  const visibleRows = useMemo(
    () =>
      rows.filter(
        (row) =>
          (search.stage === undefined || stageOf(row.state) === search.stage) &&
          activeFilters.every((id) => {
            const filter = SECONDARY_FILTERS[id];
            return row.kind === 'scanned'
              ? filter.scanned(row.device, hasCredentials(getCreds(row.key)))
              : filter.progress();
          }),
      ),
    [rows, search.stage, activeFilters, getCreds],
  );

  const toggleStage = (stage: StageId) => setSearch({ stage: search.stage === stage ? undefined : stage });
  const toggleFilter = (id: SecondaryFilterId) =>
    setSearch({
      filter: serializeFilterList(
        activeFilters.includes(id) ? activeFilters.filter((other) => other !== id) : [...activeFilters, id],
      ),
    });

  // the attempt param opens its row once; after that only the operator moves the row
  const attemptRowKey = rows.find((row) => row.kind === 'scanned' && row.attemptId === search.attempt)?.key;
  useEffect(() => {
    if (attemptRowKey !== undefined) setExpandedKeys((prev) => new Set(prev).add(attemptRowKey));
  }, [search.attempt, attemptRowKey]);

  const isExpanded = (row: UnifiedRow) => expandedKeys.has(row.key);
  const toggleExpand = (row: UnifiedRow) => {
    if (expandedKeys.has(row.key) && row.kind === 'scanned' && row.attemptId === search.attempt) {
      setSearch({ attempt: undefined });
    }
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      return next;
    });
  };

  const orphanAttempt =
    search.attempt !== undefined && !rows.some((row) => row.kind === 'scanned' && row.attemptId === search.attempt)
      ? search.attempt
      : null;

  return (
    <div className="space-y-6">
      <div className="grid gap-6 *:only:col-span-full lg:grid-cols-2">
        <ZoneBootReadinessCard zoneId={zoneId} />
        <ScanPanel
          managementSubnets={managementSubnets}
          scanSubnets={scanSubnets}
          onToggleSubnet={(subnet) => setSelectedSubnets(toggleSubnet(selectedSubnets, managementSubnets, subnet))}
          onScan={startSelectedScan}
          scanDisabledReason={scanDisabledReason}
          scanInProgress={scanInProgress}
          customSubnet={customSubnet}
          onCustomSubnetChange={setCustomSubnet}
          onAddSubnet={addManagementSubnetFn === undefined ? undefined : addManagementSubnet}
          addPending={createPrefixMutation.isPending}
          run={run}
          progress={progress}
          summary={summary}
          scanError={scanError}
          hasScannedRows={scannedDevices.length > 0}
          onRescanSubnet={rescanSubnet}
          onAbandon={abandonScan}
        />
      </div>
      <Card>
        <CardHeader className="flex flex-row items-start justify-between space-y-0">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2">
              <ServerCommissionIcon className="h-5 w-5" />
              Devices
            </CardTitle>
            <CardDescription>Enter BMC credentials, enrich, validate, then commission.</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setPasteOpen(true)}>
              <Sheet className="mr-1 h-3.5 w-3.5" />
              Paste Spreadsheet
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" aria-label="Filter devices">
                  <Filter className="mr-1 h-3.5 w-3.5" />
                  Filters
                  {activeFilters.length > 0 && <span className="ml-1 tabular-nums">{activeFilters.length}</span>}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {SECONDARY_FILTER_IDS.map((id) => (
                  <DropdownMenuCheckboxItem
                    key={id}
                    checked={activeFilters.includes(id)}
                    onCheckedChange={() => toggleFilter(id)}
                  >
                    {SECONDARY_FILTERS[id].label}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <StageStrip counts={counts} active={search.stage} onToggle={toggleStage} />
            {rows.length > 0 && (
              <span
                role="status"
                className={cn(
                  'ml-auto text-xs tabular-nums',
                  visibleRows.length === rows.length
                    ? 'text-muted-foreground'
                    : visibleRows.length === 0
                      ? 'font-medium text-amber-700 dark:text-amber-400'
                      : 'text-foreground font-medium',
                )}
              >
                {visibleRows.length} of {rows.length} devices
              </span>
            )}
          </div>
          {!scanError && scanWarning && (
            <div className="rounded-md bg-amber-500/10 p-4 text-sm whitespace-pre-line text-amber-700 dark:text-amber-400">
              {scanWarning}
            </div>
          )}

          {(rows.length > 0 || (scanDone && scanError === null)) && (
            <DevicesTable
              zoneId={zoneId}
              rows={visibleRows}
              totalRows={rows.length}
              scanEmptyLines={emptyScanLines(summary)}
              now={now}
              findings={findings}
              blockingCode={blockingCode}
              getCreds={getCreds}
              setCred={setCred}
              credsPrompt={credsPrompt}
              onDismissCredsPrompt={() => setCredsPrompt(null)}
              validatingKeys={validatingKeys}
              manufacturerByIdentity={manufacturerByIdentity}
              isExpanded={isExpanded}
              onToggleExpand={toggleExpand}
              scannedActions={{
                enrich: handleEnrich,
                cancelEnrich: handleCancelEnrich,
                retryEnrich: handleEnrich,
                validate: handleValidate,
                commission: handleCommission,
              }}
              progressActions={progressActions}
              committingKeys={committingKeys}
            />
          )}

          {orphanAttempt !== null && (
            <section className="border-border rounded-md border p-4">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-sm font-medium">Attempt</h3>
                <Button variant="ghost" size="sm" onClick={() => setSearch({ attempt: undefined })}>
                  Close
                </Button>
              </div>
              <OnboardingAttemptPanel zoneId={zoneId} jobId={orphanAttempt} candidateMacs={[]} findings={findings} />
            </section>
          )}
        </CardContent>
      </Card>
      <TabularPasteDialog
        open={pasteOpen}
        onOpenChange={setPasteOpen}
        devices={scannedDevices}
        getCreds={getCreds}
        onApply={(patches) => {
          for (const [key, patch] of Object.entries(patches)) setCred(key, patch);
          toast.success(`Filled details for ${pluralize(Object.keys(patches).length, 'server')} from the pasted rows`);
        }}
      />
    </div>
  );
}
