import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';

import type { NodeKind } from '@repo/local-lab-contract';
import { BOOT_CODE_LIST, BOOT_CODES, getErrorMessage } from '@repo/utils';
import { hubApiFetch, hubApiSignIn } from '../common/hub-client';
import { sleep } from '../common/sleep';
import type { LifecycleJobPhase, LifecycleJobRow, Machine, VerifyFinding } from '../contract';
import { RedisConnectionsService } from '../datastore/redis-connections.service';
import { LifecycleJobsReaderService } from '../hub/lifecycle-jobs.reader';
import { URLS } from '../ports';
import { QueueReaderService } from '../queues/queue-reader.service';
import {
  HUB_QUEUE_PREFIX,
  QUEUE_LIST_STATES,
  QUEUE_SET_STATES,
  QUEUE_ZSET_STATES,
  queueKey,
  SAGA_QUEUE_NAMES,
} from '../queues/saga-topology';
import type { RunState } from '../runner/runner.service';
import { RunnerService } from '../runner/runner.service';
import { BootReadinessService } from './boot-readiness.service';
import { type FleetOpLease, FleetOpRegistry } from './fleet-op-registry';
import { FleetPowerService } from './fleet-power.service';
import { type RosterNode, seededDeviceId } from './fleet-roster';

const HubServerStorageSchema = z
  .object({
    storageLayouts: z
      .object({
        configs: z
          .array(
            z.object({ disks: z.array(z.unknown()).optional(), disk_group_name: z.string().nullish() }).passthrough(),
          )
          .optional(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

type DiskSignature = { total: number; groups: string[] };

const INVENTORY_JOB_TYPE = 'InventoryCollection';
// the job row's createdAt comes from the hub database clock, not the lab's
const JOB_CLOCK_SLACK_MS = 5_000;
// newest first, and the job a discover waits on is minutes old at most
const JOB_SCAN_LIMIT = 25;
// the collection saga's step that waits for the node to network-boot into Hydra OS Live
const BROKKR_LIVE_STEP = 'wait_for_brokkr_live';

type InventoryWait =
  | { kind: 'settled'; job: LifecycleJobRow | null }
  | { kind: 'blocked'; job: LifecycleJobRow; finding: VerifyFinding };

// a finding carries no severity of its own; the shared code registry decides
function isErrorBootFinding(f: VerifyFinding): boolean {
  const code = BOOT_CODE_LIST.find((c) => c === f.code);
  return code !== undefined && BOOT_CODES[code].severity === 'error';
}

// @repo/lifecycle owns TERMINAL_PHASES but needs @repo/database; keyed by the contract phase so a new phase fails to compile
const TERMINAL: Record<LifecycleJobPhase, boolean> = {
  REQUESTED: false,
  AUTHORIZING: false,
  SCHEDULED: false,
  DEFERRED: false,
  DISPATCHED: false,
  RUNNING: false,
  AWAITING_PHONE_HOME: false,
  COMPLETED: true,
  FAILED: true,
  ABORTED: true,
};

function pickInventoryJob(rows: LifecycleJobRow[], sinceMs: number, trackedId: string | null): LifecycleJobRow | null {
  const inventory = rows.filter((j) => j.jobType === INVENTORY_JOB_TYPE);
  return (
    inventory.find((j) => j.createdAtMs >= sinceMs - JOB_CLOCK_SLACK_MS) ??
    // a coalesced request joins an older job, which stops matching "not terminal" the tick it ends
    inventory.find((j) => j.id === trackedId) ??
    inventory.find((j) => !TERMINAL[j.phase]) ??
    null
  );
}

// HOLDING_STATUSES of packages/plugins/ufm/backend/ufm-partition.repository.ts, pinned by test_reset_parity.py:
// the host's GUIDs may still sit in a partition, and the plugin refuses to attach them to another rental.
const UFM_HOLDING_STATUSES = ['apply_pending', 'applied', 'apply_failed', 'release_pending', 'release_failed'];
const JOB_FAILED_PHASES = ['FAILED', 'ABORTED'];
// a phase the hub adds later reads as not ended, so the reset keeps waiting until its deadline
const jobEnded = (phase: string): boolean => Object.hasOwn(TERMINAL, phase) && TERMINAL[phase as LifecycleJobPhase];

const UfmMembershipRowSchema = z.object({
  deployment_id: z.string(),
  device_id: z.string(),
  status: z.string(),
  last_error: z.string().nullable(),
  last_plan_id: z.string().nullable(),
  deployment_open: z.boolean(),
});
type UfmMembership = z.infer<typeof UfmMembershipRowSchema>;

const DeprovisionJobRowSchema = z.object({ id: z.string(), phase: z.string(), error: z.string().nullable() });
type DeprovisionJob = z.infer<typeof DeprovisionJobRowSchema>;

function jobState(job: DeprovisionJob | null): string {
  return job ? `job ${job.id} is ${job.phase}` : 'the hub has no Deprovision job for it';
}

function ufmRowCleanup(deploymentId: string): string {
  return (
    `clear the plugin_ufm.membership row of deployment ${deploymentId} and remove its GUIDs from the partition ` +
    '(on the sim, a restart of the ufm-sim process clears every partition)'
  );
}

/** Only before the hub ends the deployment: after that the DELETE answers 404, and the row cleanup is left. */
function ufmRecovery(deploymentId: string): string {
  return (
    `end its rental from the hub (DELETE /api/v1/deployments/${deploymentId}/deprovision) before resetting, ` +
    `or ${ufmRowCleanup(deploymentId)}`
  );
}

function describeSignature(sig: DiskSignature): string {
  return `${sig.total} disk(s) in [${sig.groups.join(', ')}]`;
}

@Injectable()
export class FleetResetService {
  private readonly log = new Logger(FleetResetService.name);
  private discoverDeadlineMs = 420_000;
  // long enough that a slow TCG boot still reaches Hydra OS Live before readiness is consulted
  private hydraOsLiveStallMs = 120_000;
  private ufmReleaseTimeoutMs = 300_000;
  private ufmReleasePollMs = 5_000;

  constructor(
    private readonly runner: RunnerService,
    private readonly queueReader: QueueReaderService,
    private readonly power: FleetPowerService,
    private readonly opRegistry: FleetOpRegistry,
    private readonly connections: RedisConnectionsService,
    @Inject(LifecycleJobsReaderService) private readonly lifecycleJobs: Pick<LifecycleJobsReaderService, 'list'>,
    @Inject(BootReadinessService) private readonly readiness: Pick<BootReadinessService, 'getBootReadiness'>,
  ) {}

  discoverNative(node: RosterNode, lease?: FleetOpLease): string {
    const nodeName = node.name;
    const deviceId = seededDeviceId(node, 'reset or discover');
    const hubBase = URLS.hubBase;

    const run = this.runner.create({ section: 'fleet', opId: 'discover', label: `discover ${nodeName}` });
    lease?.bind(run.runId);
    this.log.log(`fleet discover: ${nodeName}`);

    void (async () => {
      try {
        if ((await this.readPower(nodeName)) === 'off') {
          this.runner.emit(run, `[discover] FAILED: ${nodeName} is powered off — power it on, then rediscover\r\n`);
          this.runner.finalize(run, 1);
          return;
        }
        const jar = await hubApiSignIn(hubBase);

        let payloadWarned = false;
        const warnIfUnparsable = (respCode: number, respBody: unknown): void => {
          if (payloadWarned || respCode !== 200 || HubServerStorageSchema.safeParse(respBody).success) return;
          this.runner.emit(run, `[discover] hub server payload didn't parse — treating storageLayouts as empty\r\n`);
          payloadWarned = true;
        };

        const readSignature = async (): Promise<DiskSignature> => {
          const { code, body } = await hubApiFetch(hubBase, jar, 'GET', `/api/v1/servers/${deviceId}`);
          warnIfUnparsable(code, body);
          return this.diskSignature(code === 200 ? body : null);
        };

        const before = await readSignature();
        this.runner.emit(
          run,
          `[discover] forcing discovery on ${nodeName} (${deviceId.slice(-4)}) -- storageLayouts has ${before.total} disk(s)\r\n`,
        );
        this.runner.emit(
          run,
          `[discover] the node must be powered on + in Hydra OS Live so the agent can answer collection\r\n`,
        );

        const sinceMs = Date.now();
        const { code: discCode, body: discBody } = await hubApiFetch(
          hubBase,
          jar,
          'POST',
          `/api/v1/servers/${deviceId}/collect-inventory`,
          {},
        );
        if (discCode !== 200) {
          this.runner.emit(run, `[discover] force-discovery rejected (${discCode}): ${JSON.stringify(discBody)}\r\n`);
          this.runner.finalize(run, 1);
          return;
        }
        this.runner.emit(run, `[discover] inventory collection requested -- waiting for its lifecycle job\r\n`);

        const wait = await this.awaitInventoryJob(run, nodeName, deviceId, sinceMs);
        if (wait.kind === 'blocked') {
          this.runner.emit(
            run,
            `[discover] FAILED: InventoryCollection job ${wait.job.id} waits for Hydra OS Live behind ${wait.finding.code}: ${wait.finding.detail}\r\n`,
          );
          this.runner.finalize(run, 1);
          return;
        }
        const job = wait.job;
        const seconds = Math.round(this.discoverDeadlineMs / 1000);
        if (!job) {
          this.runner.emit(
            run,
            `[discover] FAILED: no InventoryCollection lifecycle job seen for ${nodeName} within ${seconds}s -- check the spoke logs (the node must be powered on in Hydra OS Live)\r\n`,
          );
          this.runner.finalize(run, 1);
          return;
        }
        if (!TERMINAL[job.phase]) {
          this.runner.emit(
            run,
            `[discover] FAILED: InventoryCollection job ${job.id} still ${job.phase} after ${seconds}s\r\n`,
          );
          this.runner.finalize(run, 1);
          return;
        }
        if (job.phase !== 'COMPLETED') {
          const reason = job.error ? `: ${job.error}` : '';
          this.runner.emit(run, `[discover] FAILED: InventoryCollection job ${job.id} ended ${job.phase}${reason}\r\n`);
          this.runner.finalize(run, 1);
          return;
        }

        const after = await readSignature();
        const unchanged = after.total === before.total && after.groups.join(',') === before.groups.join(',');
        this.runner.emit(
          run,
          unchanged
            ? `[discover] job ${job.id} COMPLETED -- layout unchanged — no-op (${describeSignature(after)})\r\n`
            : `[discover] job ${job.id} COMPLETED -- storageLayouts changed from ${describeSignature(before)} to ${describeSignature(after)}; open the disk-layout picker\r\n`,
        );
        this.runner.finalize(run, 0);
      } catch (e) {
        const msg = e instanceof TypeError ? `Hub API not reachable at ${hubBase}` : getErrorMessage(e);
        this.runner.emit(run, `[discover] error: ${msg}\r\n`);
        this.runner.finalize(run, 1);
      } finally {
        lease?.release();
      }
    })();
    return run.runId;
  }

  /** An unreadable power state reads 'unknown' and never blocks a discover. */
  private async readPower(nodeName: string): Promise<Machine['power']> {
    try {
      const machines = await this.power.machines();
      return machines.find((m) => m.configured && m.name === nodeName)?.power ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private async blockingBootFinding(nodeName: string): Promise<VerifyFinding | null> {
    try {
      const report = await this.readiness.getBootReadiness(nodeName);
      return report.findings.find((f) => (f.node === nodeName || f.node === null) && isErrorBootFinding(f)) ?? null;
    } catch {
      return null;
    }
  }

  /** Settles on a terminal job or the last seen (null when none) at the deadline; blocks early on a Hydra OS Live stall readiness explains. */
  private async awaitInventoryJob(
    run: RunState,
    nodeName: string,
    deviceId: string,
    sinceMs: number,
  ): Promise<InventoryWait> {
    let tracked: LifecycleJobRow | null = null;
    let readWarned = false;
    // the lab clock, not the step's recordedAtMs: the hub clock can differ by JOB_CLOCK_SLACK_MS
    let stalledSince: number | null = null;
    const deadline = Date.now() + this.discoverDeadlineMs;
    while (Date.now() < deadline) {
      await sleep(10_000);
      const page = await this.lifecycleJobs.list({ phases: [], deviceId, limit: JOB_SCAN_LIMIT, offset: 0 });
      if (page.readError && !readWarned) {
        this.runner.emit(run, `[discover] lifecycle job read failed: ${page.readError}\r\n`);
        readWarned = true;
      }
      const job = pickInventoryJob(page.rows, sinceMs, tracked?.id ?? null);
      if (!job) continue;
      if (tracked?.id !== job.id || tracked?.phase !== job.phase) {
        this.runner.emit(run, `[discover] InventoryCollection job ${job.id}: ${job.phase}\r\n`);
      }
      tracked = job;
      if (TERMINAL[job.phase]) return { kind: 'settled', job };
      if (job.latestStep?.stepName !== BROKKR_LIVE_STEP) {
        stalledSince = null;
        continue;
      }
      stalledSince ??= Date.now();
      if (Date.now() - stalledSince < this.hydraOsLiveStallMs) continue;
      const finding = await this.blockingBootFinding(nodeName);
      if (finding) return { kind: 'blocked', job, finding };
    }
    return { kind: 'settled', job: tracked };
  }

  private diskSignature(body: unknown): DiskSignature {
    const parsed = HubServerStorageSchema.safeParse(body);
    const configs = parsed.success ? (parsed.data.storageLayouts?.configs ?? []) : [];
    const total = configs.reduce((sum, c) => sum + (c.disks?.length ?? 0), 0);
    const groups = configs.map((c) => c.disk_group_name ?? '').sort();
    return { total, groups };
  }

  private rosterNode(name: string): RosterNode {
    const node = this.power.roster().find((n) => n.name === name);
    if (!node) throw new NotFoundException(`unknown node '${name}'`);
    return node;
  }

  discover(name: string): string {
    const node = this.rosterNode(name);
    seededDeviceId(node, 'reset or discover');
    // acquire before runner.create so a 409 never leaves an orphan run behind.
    const lease = this.opRegistry.acquire({ kind: 'node', name }, `discover ${name}`);
    try {
      return this.discoverNative(node, lease);
    } catch (e) {
      lease.release();
      throw e;
    }
  }

  /** Ordering: discover affected devices → power-cycle them (clears stale Hydra OS Live) → reset Postgres → reset Redis → commit Postgres only after Redis succeeds. */
  reset(name: string): string {
    const node = this.rosterNode(name);
    seededDeviceId(node, 'reset or discover');
    // acquire before runner.create so a 409 never leaves an orphan run behind.
    const lease = this.opRegistry.acquire({ kind: 'fleet' }, `reset ${name}`);
    let run: RunState;
    try {
      run = this.runner.create({ section: 'fleet', opId: 'reset', label: `reset ${name}` });
      lease.bind(run.runId);
    } catch (e) {
      lease.release();
      throw e;
    }
    this.log.log(`fleet reset: ${name}`);
    void this.resetDeviceNative(node, run)
      .then(() => this.runner.finalize(run, 0))
      .catch((err) => {
        this.runner.emit(run, `\r\n[error] ${getErrorMessage(err)}\r\n`);
        this.runner.finalize(run, 1);
      })
      .finally(() => lease.release());
    return run.runId;
  }

  async resetDeviceNative(
    node: RosterNode,
    run: RunState,
  ): Promise<{
    deployments_closed: number;
    reservations_closed: number;
    lifecycle_reset: number;
    jobs_deleted: number;
    device_status_reset: number;
    atom_keys_deleted: number;
    bull_effects_deleted: number;
    saga_jobs_deleted: number;
  }> {
    const nodeName = node.name;
    const deviceId = seededDeviceId(node, 'reset or discover');

    this.runner.emit(run, `\r\n[reset] ${nodeName} (${deviceId.slice(-4)}) -> clean INVENTORY\r\n`);

    const pgUrl = process.env.HUB_DATABASE_URL ?? URLS.pg;
    const redisUrl = this.connections.url('bridge');

    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: pgUrl, max: 2 });
    try {
      const affected = await this.discoverAffectedDevices(pool, deviceId);
      if (affected.length === 0) {
        throw new Error(`device ${deviceId} has no Server row (run sim:seed first)`);
      }

      const roster = this.power.roster();
      const cycleNodes: RosterNode[] = [];
      for (const { deviceId: dId } of affected) {
        const sibling = roster.find((n) => n.deviceId === dId);
        if (!sibling) {
          this.log.warn(`skipping device id ${dId} — not in the active fleet roster, cannot map to a node`);
          continue;
        }
        if (!cycleNodes.includes(sibling)) cycleNodes.push(sibling);
      }

      if (affected.length > 1) {
        this.runner.emit(run, `[reset] co-reserved siblings will also reset: ${affected.length - 1} device(s)\r\n`);
      }
      if (cycleNodes.length === 0) {
        throw new Error(
          `no fleet nodes resolved for affected devices [${affected.map((a) => a.deviceId).join(', ')}] -- hub seed is out of sync with the current fleet.yml? (re-run sim:seed)`,
        );
      }

      await this.releaseUfmMemberships(
        run,
        pool,
        affected.map((a) => a.deviceId),
      );

      for (const cycleNode of cycleNodes) {
        this.runner.emit(run, `[reset] power-cycle ${cycleNode.name} (clears stale Hydra OS Live session)\r\n`);
        const cycle: Record<NodeKind, () => Promise<number>> = {
          vm: () => this.power.powerCycleRedfish(cycleNode.name),
          baremetal: async () => {
            await this.power.baremetalPower(cycleNode.name, 'powercycle');
            return 0;
          },
        };
        const rc = await cycle[cycleNode.kind]();
        if (rc !== 0) {
          throw new Error(
            `power-cycle for ${cycleNode.name} failed (exit ${rc}) -- reset aborted (hub/redis untouched)`,
          );
        }
      }

      const affectedDeviceIds = affected.map((a) => a.deviceId);
      const affectedForRedis = affected.map((a) => ({ deviceId: a.deviceId, zoneId: a.zoneId }));

      const client = await pool.connect();
      let pgCounts: Record<string, number>;
      let redisCounts: Record<string, number>;
      try {
        await client.query('BEGIN');

        pgCounts = await this.resetPostgres(client, deviceId, affectedDeviceIds);
        for (const [k, v] of Object.entries(pgCounts)) {
          this.runner.emit(run, `[reset] postgres: ${k}=${v}\r\n`);
        }

        redisCounts = await this.resetRedis(redisUrl, affectedForRedis);
        for (const [k, v] of Object.entries(redisCounts)) {
          this.runner.emit(run, `[reset] redis: ${k}=${v}\r\n`);
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

      this.runner.emit(run, `[reset] reset complete for ${nodeName}\r\n`);
      return {
        deployments_closed: pgCounts.deployments_closed ?? 0,
        reservations_closed: pgCounts.reservations_closed ?? 0,
        lifecycle_reset: pgCounts.lifecycle_reset ?? 0,
        jobs_deleted: pgCounts.jobs_deleted ?? 0,
        device_status_reset: pgCounts.device_status_reset ?? 0,
        atom_keys_deleted: redisCounts.atom_keys_deleted ?? 0,
        bull_effects_deleted: redisCounts.bull_effects_deleted ?? 0,
        saga_jobs_deleted: redisCounts.saga_jobs_deleted ?? 0,
      };
    } finally {
      await pool.end();
    }
  }

  /** Rows of plugin_ufm.membership; none when the table is absent (a tree without the ufm plugin). */
  private async ufmMemberships(pool: import('pg').Pool, where: string, params: unknown[]): Promise<UfmMembership[]> {
    const client = await pool.connect();
    try {
      const table = await client.query("SELECT to_regclass('plugin_ufm.membership') IS NOT NULL AS present");
      if (!z.object({ present: z.boolean() }).safeParse(table.rows[0]).data?.present) return [];
      const result = await client.query(
        `SELECT m.deployment_id, m.device_id, m.status, m.last_error, m.last_plan_id,
                (d.id IS NOT NULL AND d."endDate" IS NULL) AS deployment_open
         FROM plugin_ufm.membership m
         LEFT JOIN "Deployment" d ON d.id = m.deployment_id
         WHERE ${where} ORDER BY m.deployment_id`,
        params,
      );
      return z.array(UfmMembershipRowSchema).parse(result.rows);
    } finally {
      client.release();
    }
  }

  /** The newest hub Deprovision job of the deployment; the DELETE's 200 body does not always carry its id. */
  private async deprovisionJob(pool: import('pg').Pool, deploymentId: string): Promise<DeprovisionJob | null> {
    const client = await pool.connect();
    try {
      const result = await client.query(
        `SELECT id, phase, error FROM "LifecycleJob"
         WHERE "deploymentId" = $1 AND "jobType" = 'Deprovision'
         ORDER BY "createdAt" DESC LIMIT 1`,
        [deploymentId],
      );
      return result.rows.length === 0 ? null : DeprovisionJobRowSchema.parse(result.rows[0]);
    } finally {
      client.release();
    }
  }

  /**
   * Ends through the hub every open deployment whose UFM membership still holds one of `deviceIds`, then waits
   * until the plugin has released each one and the hub's Deprovision job has COMPLETED. The SQL reset closes a
   * Deployment without the hub, so the plugin would never detach and the next provision of the node is refused.
   * The plugin releases the membership before the hub enqueues the deprovision saga, so the wait anchors on the
   * job too. Throws with the recovery when the hub is unreachable or refuses, or the release or job fails or
   * outlives the deadline; nothing has been reset at that point.
   */
  private async releaseUfmMemberships(run: RunState, pool: import('pg').Pool, deviceIds: string[]): Promise<void> {
    const found = await this.ufmMemberships(pool, 'm.device_id = ANY($1) AND m.status = ANY($2)', [
      deviceIds,
      UFM_HOLDING_STATUSES,
    ]);
    const released = await this.ufmMemberships(pool, "m.device_id = ANY($1) AND m.status = 'released'", [deviceIds]);
    // The hub ends the rental as it dispatches the deprovision saga, so a Deprovision job that has not ended, not an
    // open deployment, is what says a saga may still be wiping the node: wait for it, end nothing.
    const runningDeployments = new Set<string>();
    for (const deploymentId of new Set([...found, ...released].map((m) => m.deployment_id))) {
      const job = await this.deprovisionJob(pool, deploymentId);
      if (job && !jobEnded(job.phase)) runningDeployments.add(deploymentId);
    }
    const inFlight = [...found, ...released].filter((m) => runningDeployments.has(m.deployment_id));
    const holding = found.filter((m) => !runningDeployments.has(m.deployment_id));
    if (holding.length === 0 && inFlight.length === 0) return;
    if (holding.length === 0) {
      this.runner.emit(
        run,
        `[reset] ufm: deployment ${inFlight[0].deployment_id} is already ending; waiting for its deprovision before resetting\r\n`,
      );
    }
    for (const m of holding) {
      if (!m.deployment_open) {
        throw new Error(
          `device ${m.device_id} still holds a UFM membership (${m.status}) of deployment ${m.deployment_id}, which has already ended, so the hub cannot release it; ${ufmRowCleanup(m.deployment_id)} before resetting -- reset aborted (hub/redis untouched)`,
        );
      }
    }

    const hubBase = URLS.hubBase;
    const deadline = Date.now() + this.ufmReleaseTimeoutMs;
    const seconds = Math.round(this.ufmReleaseTimeoutMs / 1000);
    let jar = new Map<string, string>();
    if (holding.length > 0) {
      try {
        jar = await hubApiSignIn(hubBase);
      } catch (e) {
        const msg = e instanceof TypeError ? `Hub API not reachable at ${hubBase}` : getErrorMessage(e);
        throw new Error(
          `cannot sign in to the hub to release the UFM membership (${msg}); ${ufmRecovery(holding[0].deployment_id)} -- reset aborted (hub/redis untouched)`,
        );
      }
    }

    for (const m of holding) {
      this.runner.emit(
        run,
        `[reset] ufm: device ${m.device_id} holds a UFM membership (${m.status}); ending deployment ${m.deployment_id} through the hub\r\n`,
      );
      for (;;) {
        let code: number;
        let body: unknown;
        try {
          ({ code, body } = await hubApiFetch(
            hubBase,
            jar,
            'DELETE',
            `/api/v1/deployments/${m.deployment_id}/deprovision`,
          ));
        } catch (e) {
          const msg = e instanceof TypeError ? `Hub API not reachable at ${hubBase}` : getErrorMessage(e);
          throw new Error(`${msg}; ${ufmRecovery(m.deployment_id)} -- reset aborted (hub/redis untouched)`);
        }
        if (code === 200) break;
        if (code === 409 && Date.now() < deadline) {
          this.runner.emit(
            run,
            `[reset] ufm: hub answered 409 for deployment ${m.deployment_id} (a lifecycle operation is in flight); retrying\r\n`,
          );
          await sleep(this.ufmReleasePollMs);
          continue;
        }
        throw new Error(
          `the hub refused to end deployment ${m.deployment_id} (${code}: ${JSON.stringify(body)}); ${ufmRecovery(m.deployment_id)} -- reset aborted (hub/redis untouched)`,
        );
      }
    }

    const planBefore = new Map([...holding, ...inFlight].map((m) => [m.deployment_id, m.last_plan_id]));
    const deploymentIds = [...planBefore.keys()];
    for (;;) {
      const rows = await this.ufmMemberships(pool, 'm.deployment_id = ANY($1)', [deploymentIds]);
      const jobs = new Map<string, DeprovisionJob | null>();
      for (const d of deploymentIds) jobs.set(d, await this.deprovisionJob(pool, d));

      const failed = rows.find(
        (r) => r.status === 'release_failed' && r.last_plan_id !== planBefore.get(r.deployment_id),
      );
      if (failed) {
        throw new Error(
          `the UFM release of deployment ${failed.deployment_id} failed (${failed.last_error ?? 'no error recorded'}); ${ufmRowCleanup(failed.deployment_id)}`,
        );
      }
      const pending = rows.filter((r) => UFM_HOLDING_STATUSES.includes(r.status));
      for (const [deploymentId, job] of jobs) {
        if (!job || !JOB_FAILED_PHASES.includes(job.phase)) continue;
        const held = pending.some((r) => r.deployment_id === deploymentId);
        throw new Error(
          `the hub's deprovision of deployment ${deploymentId} ended ${job.phase} (job ${job.id}: ${job.error ?? 'no error recorded'}); ` +
            (held
              ? ufmRowCleanup(deploymentId)
              : 'run the reset again: its UFM membership is released and no deprovision is running, so the SQL reset can clean the node'),
        );
      }
      const running = [...jobs].filter(([, j]) => j?.phase !== 'COMPLETED');
      if (pending.length === 0 && running.length === 0) {
        this.runner.emit(
          run,
          `[reset] ufm: released ${deploymentIds.length} membership(s); the hub finished each deprovision\r\n`,
        );
        return;
      }
      if (Date.now() >= deadline) {
        if (pending.length > 0) {
          const r = pending[0];
          throw new Error(
            `the UFM membership of deployment ${r.deployment_id} is still ${r.status} after ${seconds}s; ${ufmRowCleanup(r.deployment_id)}`,
          );
        }
        const [deploymentId, job] = running[0];
        throw new Error(
          `the hub's deprovision of deployment ${deploymentId} is still running after ${seconds}s (${jobState(job)}); wait for it to end before resetting again`,
        );
      }
      await sleep(this.ufmReleasePollMs);
    }
  }

  private async discoverAffectedDevices(
    pool: import('pg').Pool,
    deviceId: string,
  ): Promise<{ deviceId: string; name: string; zoneId: string }[]> {
    const client = await pool.connect();
    try {
      const serverRow = await client.query('SELECT id FROM "Server" WHERE "deviceId" = $1', [deviceId]);
      if (serverRow.rows.length === 0) return [];
      const serverId: string = serverRow.rows[0].id;

      const openSiblingServers = `
        SELECT sir2."serverId" FROM "ServersInReservation" sir2
        JOIN "Reservation" r2 ON r2.id = sir2."reservationId"
        WHERE r2."endDate" IS NULL
          AND sir2."reservationId" IN (
            SELECT sir."reservationId" FROM "ServersInReservation" sir
            JOIN "Reservation" r ON r.id = sir."reservationId"
            WHERE sir."serverId" = $2 AND r."endDate" IS NULL
          )`;

      const result = await client.query(
        `SELECT d.id, d.name, d."zoneId" FROM "Device" d
         JOIN "Server" s ON s."deviceId" = d.id
         WHERE s.id = $1 OR s.id IN (${openSiblingServers})`,
        [serverId, serverId],
      );
      return result.rows.map((r: Record<string, unknown>) => ({
        deviceId: String(r.id),
        name: String(r.name),
        zoneId: String(r.zoneId),
      }));
    } finally {
      client.release();
    }
  }

  private async resetPostgres(
    client: import('pg').PoolClient,
    targetDeviceId: string,
    affectedDeviceIds: string[],
  ): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};

    const serverRow = await client.query('SELECT id FROM "Server" WHERE "deviceId" = $1', [targetDeviceId]);
    if (serverRow.rows.length === 0) {
      throw new Error(`device ${targetDeviceId} has no Server row (run sim:seed first)`);
    }
    const serverId: string = serverRow.rows[0].id;

    const openSiblingServers = `
      SELECT sir2."serverId" FROM "ServersInReservation" sir2
      JOIN "Reservation" r2 ON r2.id = sir2."reservationId"
      WHERE r2."endDate" IS NULL
        AND sir2."reservationId" IN (
          SELECT sir."reservationId" FROM "ServersInReservation" sir
          JOIN "Reservation" r ON r.id = sir."reservationId"
          WHERE sir."serverId" = $2 AND r."endDate" IS NULL
        )`;

    const deployRes = await client.query(
      `UPDATE "Deployment" SET "endDate" = NOW(), "updatedAt" = NOW()
       WHERE "endDate" IS NULL AND ("serverId" = $1 OR "serverId" IN (${openSiblingServers}))`,
      [serverId, serverId],
    );
    counts.deployments_closed = deployRes.rowCount ?? 0;

    const resrvRes = await client.query(
      `UPDATE "Reservation" SET "endDate" = NOW(), "updatedAt" = NOW()
       WHERE "endDate" IS NULL
       AND id IN (SELECT "reservationId" FROM "ServersInReservation" WHERE "serverId" = $1)`,
      [serverId],
    );
    counts.reservations_closed = resrvRes.rowCount ?? 0;

    const lcRes = await client.query(
      `UPDATE "Server" SET "lifecycleStatus" = 'INVENTORY', "updatedAt" = NOW()
       WHERE "lifecycleStatus" != 'INVENTORY'
       AND (id = $1 OR id IN (${openSiblingServers}))`,
      [serverId, serverId],
    );
    counts.lifecycle_reset = lcRes.rowCount ?? 0;

    const jobRes = await client.query('DELETE FROM "Job" WHERE "deviceId" = ANY($1)', [affectedDeviceIds]);
    counts.jobs_deleted = jobRes.rowCount ?? 0;

    const devRes = await client.query(
      `UPDATE "Device" SET status = 'ACTIVE', "updatedAt" = NOW()
       WHERE id = ANY($1) AND status != 'ACTIVE'`,
      [affectedDeviceIds],
    );
    counts.device_status_reset = devRes.rowCount ?? 0;

    return counts;
  }

  private async resetRedis(
    url: string,
    devices: { deviceId: string; zoneId: string }[],
  ): Promise<Record<string, number>> {
    const Redis = (await import('ioredis')).default;
    const r = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2, connectTimeout: 5_000 });
    r.on('error', () => {});

    try {
      const allAtomKeys: string[] = [];
      const allBullKeys: string[] = [];
      const sagaJobsByQueue = new Map<string, string[]>();

      for (const { deviceId: dId, zoneId } of devices) {
        allAtomKeys.push(
          `${zoneId}:device:${dId}:device_record`,
          `${zoneId}:device:${dId}:pointers`,
          `${zoneId}:device:${dId}:config:netplan:live`,
        );

        let cursor = '0';
        do {
          const [next, keys] = await r.scan(cursor, 'MATCH', `${zoneId}:device:${dId}:lifecycle:*`, 'COUNT', 200);
          cursor = next;
          for (const k of keys) allAtomKeys.push(k);
        } while (cursor !== '0');

        cursor = '0';
        do {
          const [next, keys] = await r.scan(
            cursor,
            'MATCH',
            queueKey(HUB_QUEUE_PREFIX, 'device-status-effects', `device-${dId}-*`),
            'COUNT',
            200,
          );
          cursor = next;
          for (const k of keys) allBullKeys.push(k);
        } while (cursor !== '0');

        for (const queue of SAGA_QUEUE_NAMES) {
          const prefix = `${zoneId}:${queue}:`;
          cursor = '0';
          do {
            const [next, keys] = await r.scan(cursor, 'MATCH', `${prefix}${dId}-*`, 'COUNT', 200);
            cursor = next;
            for (const k of keys) {
              const mapKey = `${zoneId}:${queue}`;
              const jobId = k.slice(prefix.length);
              const existing = sagaJobsByQueue.get(mapKey) ?? [];
              existing.push(jobId);
              sagaJobsByQueue.set(mapKey, existing);
            }
          } while (cursor !== '0');
        }
      }

      const counts: Record<string, number> = { atom_keys_deleted: 0, bull_effects_deleted: 0, saga_jobs_deleted: 0 };

      if (allAtomKeys.length === 0 && allBullKeys.length === 0 && sagaJobsByQueue.size === 0) {
        return counts;
      }

      const pipe = r.multi();
      if (allAtomKeys.length > 0) {
        pipe.del(...allAtomKeys);
      }
      if (allBullKeys.length > 0) {
        pipe.del(...allBullKeys);
      }

      for (const [mapKey, jobIds] of sagaJobsByQueue.entries()) {
        const parts = mapKey.split(':');
        const zoneId = parts.slice(0, -1).join(':');
        const queue = parts[parts.length - 1];
        const prefix = `${zoneId}:${queue}:`;
        pipe.del(...jobIds.map((jid) => `${prefix}${jid}`));
        for (const jid of jobIds) {
          for (const idx of QUEUE_LIST_STATES) {
            pipe.lrem(`${prefix}${idx}`, 0, jid);
          }
          for (const idx of QUEUE_ZSET_STATES) {
            pipe.zrem(`${prefix}${idx}`, jid);
          }
          for (const idx of QUEUE_SET_STATES) {
            pipe.srem(`${prefix}${idx}`, jid);
          }
        }
      }

      const results = await pipe.exec();
      if (!results) return counts;

      let i = 0;
      if (allAtomKeys.length > 0) {
        counts.atom_keys_deleted = Number(results[i]?.[1] ?? 0);
        i++;
      }
      if (allBullKeys.length > 0) {
        counts.bull_effects_deleted = Number(results[i]?.[1] ?? 0);
        i++;
      }

      const perJobOps = QUEUE_LIST_STATES.length + QUEUE_ZSET_STATES.length + QUEUE_SET_STATES.length;
      for (const jobIds of sagaJobsByQueue.values()) {
        counts.saga_jobs_deleted += Number(results[i]?.[1] ?? 0);
        i += 1 + jobIds.length * perJobOps;
      }

      return counts;
    } finally {
      r.disconnect();
    }
  }

  async countActiveSagaJobs(): Promise<number> {
    return this.queueReader.inFlightCount();
  }
}
