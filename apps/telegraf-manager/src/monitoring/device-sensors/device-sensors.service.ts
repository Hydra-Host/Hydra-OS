// Partial results are intentional: a failed/timed-out probe contributes nothing, so one dead sensor endpoint never zeroes out the rest of the device.

import { Injectable } from '@nestjs/common';

import {
  CHASSIS_STATUS_MEASUREMENTS,
  HostConcurrencyGovernor,
  KIND_CDU,
  KIND_SERVER,
  TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY,
  TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS,
  TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY,
  chassisStatusPoints,
  type MonitoringTier,
} from '@repo/monitoring-common';

import { logDebug, logWarning } from '../../logger';
import { CDU_TIER_GROUPS, buildCduScrapePlan, cduMeasurements } from '../common/cdu-scrape-plan.service';
import {
  FRU_PRINT_COMMAND,
  IPMI_CHASSIS_MEASUREMENTS,
  IPMI_GAP_FILL_MEASUREMENTS,
  IPMI_INVENTORY_MEASUREMENTS,
  REDFISH_OWNED,
  SENSOR_LIST_COMMAND,
  chassisExtraPoints,
  fruPoints,
  ipmiSensorPoints,
} from '../common/ipmi-sensors';
import { chassisStatusTasks, inventoryTasks, type RedfishTask } from '../common/redfish-chassis';

import type {
  DeviceVendorHints,
  IpmiReader,
  MeasurementPoints,
  MonitoringGroup,
  RedfishProbeClient,
  ScrapePlanDeps,
  SensorPoint,
  SensorProbe,
} from './device-sensors.types';

const APP_CLASS_NAME = 'DeviceSensorsService';
// bounds a paged collection read (ami serves Sensors 50 members a page, 220 on a b300 host)
const MAX_COLLECTION_PAGES = 10;

interface IpmiTask {
  readonly command: readonly string[];
  // set when parse reads ipmitool's csv output
  readonly csv?: boolean;
  readonly parse: (stdout: string) => MeasurementPoints;
}

const CHASSIS_STATUS_TASK: IpmiTask = {
  command: ['chassis', 'status'],
  parse: (out) => ({ ...chassisStatusPoints(out), ...chassisExtraPoints(out) }),
};
const REDFISH_MISSES_BEFORE_IPMI_FILL = 3;
const INVENTORY_IPMI_TASKS: readonly IpmiTask[] = [{ command: FRU_PRINT_COMMAND, parse: fruPoints }];
const CHASSIS_IPMI_NAMES = [...CHASSIS_STATUS_MEASUREMENTS, ...IPMI_CHASSIS_MEASUREMENTS.map((m) => m.name)];
const INVENTORY_IPMI_NAMES = IPMI_INVENTORY_MEASUREMENTS.map((m) => m.name);

export interface DeviceSensorsServiceOptions {
  // read per probe so a zone change applies without a restart
  probeTimeoutSeconds?: () => number;
  /** Per-host concurrency cap; a default governor is used when omitted. */
  governor?: HostConcurrencyGovernor;
  /** Absent in the CDU path and in tests that only exercise Redfish probes. */
  ipmi?: IpmiReader;
  // Live tier per device (zone controller push via TargetRegistry). Enforcing it here instead of in the
  // rendered config is what stops a tier flap from rewriting owned.conf. null: no outcome yet, collected as `full`.
  tierOf?: (deviceId: string) => MonitoringTier | null;
  // Base scrape seconds per group; a `degraded` device is throttled to 3x these (matches the old
  // render-side ×3 interval scaling). Absent groups are unthrottled.
  groupIntervalSeconds?: () => Readonly<Record<string, number>>;
  // read per collect so a zone switching a protocol off applies without a restart
  sourceDisabled?: (source: 'ipmi' | 'redfish') => boolean;
  // Monotonic-seconds clock; overridable for deterministic throttle tests.
  now?: () => number;
}

export type ProbeFactory = () => RedfishProbeClient;

export interface SensorCollection {
  points: MeasurementPoints;
  authRejected: boolean;
}

@Injectable()
export class DeviceSensorsService {
  private readonly vendorHints: DeviceVendorHints;
  private readonly probeFactory: ProbeFactory;
  private readonly scrapePlan: ScrapePlanDeps;
  private readonly governor: HostConcurrencyGovernor;
  private readonly probeTimeoutSeconds: () => number;
  private readonly ipmi: IpmiReader | null;
  private readonly localSimulationEnabled: boolean;
  readonly tierOf: (deviceId: string) => MonitoringTier | null;
  private readonly groupIntervalSeconds: () => Readonly<Record<string, number>>;
  private readonly clock: () => number;
  private readonly sourceDisabled: (source: 'ipmi' | 'redfish') => boolean;
  private readonly lastCollectAt = new Map<string, number>();
  // consecutive sensors scrapes in which redfish left out a reading it owns, per device
  private readonly redfishMisses = new Map<string, Map<string, number>>();
  // the readings ipmi filled on each device's last scrape, to log when that set changes
  private readonly lastFill = new Map<string, ReadonlySet<string>>();

  constructor(
    vendorHints: DeviceVendorHints,
    probeFactory: ProbeFactory | RedfishProbeClient,
    scrapePlan: ScrapePlanDeps,
    options: DeviceSensorsServiceOptions = {},
  ) {
    this.vendorHints = vendorHints;
    this.probeFactory = typeof probeFactory === 'function' ? probeFactory : () => probeFactory;
    this.scrapePlan = scrapePlan;
    this.governor =
      options.governor ??
      new HostConcurrencyGovernor(() => ({
        redfish: TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY,
        ipmi: TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY,
      }));
    this.probeTimeoutSeconds = options.probeTimeoutSeconds ?? (() => TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS);
    this.ipmi = options.ipmi ?? null;
    this.localSimulationEnabled = false;
    this.tierOf = options.tierOf ?? (() => null);
    this.groupIntervalSeconds = options.groupIntervalSeconds ?? (() => ({}));
    this.clock = options.now ?? (() => performance.now() / 1000);
    this.sourceDisabled = options.sourceDisabled ?? (() => false);
  }

  async collect(
    deviceId: string,
    kind: string = KIND_SERVER,
    group: MonitoringGroup = 'all',
  ): Promise<SensorCollection> {
    const probe = this.probeFactory();
    probe.resetAuth();

    if (this.localSimulationEnabled) {
      logDebug('local simulation enabled: skipping BMC sensor collection', {
        appClassName: APP_CLASS_NAME,
        jobId: deviceId,
      });
      const names = kind === KIND_CDU ? cduMeasurements().map(({ name }) => name) : this.scrapePlan.allMeasurements;
      return { points: emptyDoc(names), authRejected: false };
    }

    if (kind === KIND_SERVER) {
      const gated = this.applyTier(deviceId, group);
      if (gated !== null) return gated;
    }

    const startedAt = this.clock();
    const selection = await this.selectProbes(deviceId, kind, group);
    const doc: MeasurementPoints = emptyDoc(selection.measurementNames);

    const redfishRuns = [
      ...selection.probes.map((spec) =>
        this.governor.run(
          deviceId,
          'redfish',
          this.runProbe(
            probe,
            spec.url,
            deviceId,
            (body) => this.scrapePlan.extractPoints(body, spec),
            spec.simThermal === true,
          ),
        ),
      ),
      ...selection.redfishTasks.map((task) =>
        this.governor.run(deviceId, 'redfish', this.runProbe(probe, task.url, deviceId, task.parse)),
      ),
    ];
    const ipmi = this.sourceDisabled('ipmi') ? null : this.ipmi;
    const ipmiRuns =
      ipmi === null
        ? []
        : selection.ipmiTasks.map((task) => this.governor.run(deviceId, 'ipmi', this.runIpmi(ipmi, task, deviceId)));
    const [redfishResults, ipmiResults] = await Promise.all([Promise.all(redfishRuns), Promise.all(ipmiRuns)]);
    const results = [...redfishResults, ...ipmiResults];

    // a count of scrapes redfish left a reading out of means nothing while redfish is off, and kept, it would
    // fill alongside redfish on the first scrape after redfish is switched back on
    if (kind === KIND_SERVER && this.sourceDisabled('redfish')) this.redfishMisses.delete(deviceId);
    // only a scrape that ran the sensors plan says whether redfish supplies a reading it owns
    if (kind === KIND_SERVER && (group === 'all' || group === 'sensors') && !this.sourceDisabled('redfish')) {
      const misses = this.redfishMisses.get(deviceId) ?? new Map<string, number>();
      for (const name of REDFISH_OWNED) {
        const supplied = redfishResults.some((result) => nonEmpty(result[name]));
        misses.set(name, supplied ? 0 : (misses.get(name) ?? 0) + 1);
      }
      this.redfishMisses.set(deviceId, misses);
    }
    // the fill changes a series' sensor names, so the scrape on which it starts or stops is worth a line;
    // compared across scrapes, so a zone switching redfish off or back on is seen too
    if (kind === KIND_SERVER) {
      const before = this.lastFill.get(deviceId) ?? new Set<string>();
      const after = this.ipmiFill(deviceId);
      this.lastFill.set(deviceId, after);
      const engaged = [...after].filter((name) => !before.has(name));
      const released = [...before].filter((name) => !after.has(name));
      if (engaged.length > 0 || released.length > 0) {
        logDebug(`ipmi fill engaged=[${engaged.join(', ')}] released=[${released.join(', ')}]`, {
          appClassName: APP_CLASS_NAME,
          jobId: deviceId,
        });
      }
    }

    // redfish-first per metric: an ipmi point is dropped when redfish supplied the same metric, which for fru
    // is one field of one fru rather than the whole measurement
    const metricKey = (measurement: string, point: SensorPoint) =>
      measurement === 'bmc_fru' ? `${measurement}:${String(point.fru_id)}:${String(point.field)}` : measurement;
    const fromRedfish = new Set<string>();
    for (const result of redfishResults) {
      for (const [measurement, points] of Object.entries(result)) {
        for (const point of points) fromRedfish.add(metricKey(measurement, point));
        (doc[measurement] ??= []).push(...points);
      }
    }
    for (const result of ipmiResults) {
      for (const [measurement, points] of Object.entries(result)) {
        const kept = points.filter((point) => !fromRedfish.has(metricKey(measurement, point)));
        if (kept.length > 0) (doc[measurement] ??= []).push(...kept);
      }
    }

    if (selection.derivePsuSum && !nonEmpty(doc.bmc_chassis_power_watts) && nonEmpty(doc.sensor_psu_watts)) {
      let psuTotal = 0;
      for (const point of doc.sensor_psu_watts) {
        const value = point.value;
        psuTotal += typeof value === 'number' ? value : Number(value);
      }
      doc.bmc_chassis_power_watts = [{ value: psuTotal }];
    }

    let total = 0;
    for (const points of Object.values(doc)) {
      total += points.length;
    }
    // a zone with every protocol for this group switched off has nothing to collect, which is not a failure
    if (total === 0 && results.length > 0) {
      logWarning(`device ${deviceId}: no sensor readings collected from ${results.length} probes`, {
        appClassName: APP_CLASS_NAME,
        jobId: deviceId,
      });
    }
    const empty = results.filter((result) => Object.keys(result).length === 0).length;
    logDebug(
      `collected group=${group} probes=${results.length} empty=${empty} points=${total} ` +
        `in ${(this.clock() - startedAt).toFixed(1)}s authRejected=${probe.authRejected}`,
      { appClassName: APP_CLASS_NAME, jobId: deviceId },
    );
    return { points: doc, authRejected: probe.authRejected };
  }

  // Collect-time tier enforcement (moved off the rendered config): unauthorized/suspended skip the
  // credentialed BMC probes (ICMP-only, bmc_auth_ok=0), degraded throttles to 1/3 the base cadence.
  private applyTier(deviceId: string, group: MonitoringGroup): SensorCollection | null {
    const tier = this.tierOf(deviceId);
    if (tier === 'unauthorized' || tier === 'suspended') {
      return { points: {}, authRejected: true };
    }
    const key = `${deviceId}:${group}`;
    if (tier === 'degraded') {
      const throttleWindow = 3 * (this.groupIntervalSeconds()[group] ?? 0);
      const last = this.lastCollectAt.get(key);
      if (last !== undefined && this.clock() - last < throttleWindow) {
        return { points: {}, authRejected: false };
      }
    }
    this.lastCollectAt.set(key, this.clock());
    return null;
  }

  private async selectProbes(
    deviceId: string,
    kind: string,
    group: MonitoringGroup,
  ): Promise<{
    probes: SensorProbe[];
    redfishTasks: RedfishTask[];
    measurementNames: string[];
    ipmiTasks: readonly IpmiTask[];
    derivePsuSum: boolean;
  }> {
    if (kind === KIND_CDU) {
      // a cdu has no ipmi chassis flags, so its chassis_status scrape carries the 1m leak/pump/psu tier
      const probes = this.sourceDisabled('redfish')
        ? []
        : group === 'all'
          ? buildCduScrapePlan()
          : group === CDU_TIER_GROUPS.slow
            ? buildCduScrapePlan('slow')
            : group === CDU_TIER_GROUPS.fast
              ? buildCduScrapePlan('fast')
              : [];
      return {
        probes,
        redfishTasks: [],
        measurementNames: measurementNamesOf(probes),
        ipmiTasks: [],
        derivePsuSum: false,
      };
    }

    // vendor hints are themselves redfish reads, so a zone with redfish off skips them and every probe
    const hints = this.sourceDisabled('redfish') ? null : await this.vendorHints.get(deviceId);
    const chassis = group === 'all' || group === 'chassis_status';
    const inventory = group === 'all' || group === 'inventory';
    const probes =
      hints === null || group === 'chassis_status'
        ? []
        : group === 'all'
          ? this.scrapePlan.buildScrapePlan(hints)
          : this.scrapePlan.buildGroupedScrapePlan(hints)[group];
    const redfishTasks =
      hints === null
        ? []
        : [...(chassis ? chassisStatusTasks(hints) : []), ...(inventory ? inventoryTasks(hints) : [])];
    // ipmi runs whenever the zone allows it, so a metric only ipmi has is never lost; the merge in collect
    // drops whatever redfish also supplied
    const fill = this.ipmiFill(deviceId);
    const ipmiTasks = [
      ...(chassis
        ? [
            CHASSIS_STATUS_TASK,
            { command: SENSOR_LIST_COMMAND, csv: true, parse: (out: string) => ipmiSensorPoints(out, fill) },
          ]
        : []),
      ...(inventory ? INVENTORY_IPMI_TASKS : []),
    ];
    const ipmiNames = [
      ...(chassis ? CHASSIS_IPMI_NAMES : []),
      ...(chassis ? IPMI_GAP_FILL_MEASUREMENTS.map((m) => m.name) : []),
      ...(inventory ? INVENTORY_IPMI_NAMES : []),
    ];
    const measurementNames = [
      ...new Set([
        ...(group === 'all' ? this.scrapePlan.allMeasurements : measurementNamesOf(probes)),
        ...redfishTasks.flatMap((task) => task.measurements),
        ...ipmiNames,
      ]),
    ];
    return {
      probes,
      redfishTasks,
      measurementNames,
      ipmiTasks,
      derivePsuSum: group === 'all' || group === 'sensors',
    };
  }

  // the redfish-owned readings ipmi supplies: all with redfish off for the zone, else those redfish left out of
  // several scrapes in a row, so one slow scrape does not flip a series between the two sources' names
  private ipmiFill(deviceId: string): ReadonlySet<string> {
    if (this.sourceDisabled('redfish')) return REDFISH_OWNED;
    const misses = this.redfishMisses.get(deviceId);
    return new Set([...REDFISH_OWNED].filter((name) => (misses?.get(name) ?? 0) >= REDFISH_MISSES_BEFORE_IPMI_FILL));
  }

  /** Queued alongside the Redfish probes so the IPMI round trip overlaps them. */
  private runIpmi(reader: IpmiReader, task: IpmiTask, deviceId: string): () => Promise<MeasurementPoints> {
    return async () => {
      let stdout: string | null;
      try {
        stdout = await reader.read(deviceId, task.command, task.csv ?? false);
      } catch (error) {
        logDebug(`ipmi ${task.command.join(' ')} failed (${errorTypeName(error)})`, {
          appClassName: APP_CLASS_NAME,
          jobId: deviceId,
        });
        return {};
      }
      if (stdout === null) return {};
      return task.parse(stdout);
    };
  }

  private runProbe(
    probe: RedfishProbeClient,
    url: string,
    deviceId: string,
    parse: (body: Record<string, unknown>) => MeasurementPoints,
    simThermal = false,
  ): () => Promise<MeasurementPoints> {
    return async () => {
      const controller = new AbortController();
      let body: Record<string, unknown> | null;
      const get = (path: string) =>
        probe.get('', path, { username: '', password: '', jobId: deviceId, signal: controller.signal, simThermal });
      try {
        body = await withTimeout(
          (async () => {
            const first = await get(url);
            if (first === null || !Array.isArray(first['Members'])) return first;
            // ami pages a collection 50 at a time, and its nextLink drops the $expand the first read asked for
            const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
            const members: unknown[] = [...first['Members']];
            let next = first['Members@odata.nextLink'];
            for (let page = 1; typeof next === 'string' && page < MAX_COLLECTION_PAGES; page += 1) {
              const link =
                query === '' || next.includes(query) ? next : `${next}${next.includes('?') ? '&' : '?'}${query}`;
              const more = await get(link);
              if (more === null || !Array.isArray(more['Members'])) break;
              members.push(...more['Members']);
              next = more['Members@odata.nextLink'];
            }
            return { ...first, Members: members };
          })(),
          this.probeTimeoutSeconds(),
          controller,
        );
      } catch (error) {
        logDebug(`sensor probe failed: ${url} (${errorTypeName(error)})`, {
          appClassName: APP_CLASS_NAME,
          jobId: deviceId,
        });
        return {};
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return {};
      }
      return parse(body);
    };
  }
}

function emptyDoc(measurementNames: readonly string[]): MeasurementPoints {
  const doc: MeasurementPoints = {};
  for (const name of measurementNames) {
    doc[name] = [];
  }
  return doc;
}

function nonEmpty(points: SensorPoint[] | undefined): points is SensorPoint[] {
  return Array.isArray(points) && points.length > 0;
}

function measurementNamesOf(probes: readonly SensorProbe[]): string[] {
  const names = new Set<string>();
  for (const probe of probes) {
    for (const extract of probe.extracts) {
      names.add(extract.measurement);
    }
  }
  return [...names];
}

class TimeoutError extends Error {
  constructor(seconds: number) {
    super(`probe timed out after ${seconds}s`);
    this.name = 'TimeoutError';
  }
}

async function withTimeout<T>(promise: Promise<T>, seconds: number, controller?: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handle = setTimeout(() => {
      controller?.abort();
      reject(new TimeoutError(seconds));
    }, seconds * 1000);
    promise.then(
      (value) => {
        clearTimeout(handle);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(handle);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function errorTypeName(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}
