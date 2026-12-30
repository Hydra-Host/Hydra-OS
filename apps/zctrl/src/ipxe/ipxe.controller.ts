import { Body, Controller, Get, HttpStatus, Inject, Optional, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { ResultsService } from '../bullmq/results.service';
import { getErrorMessage } from '../common/error-utils';
import { extractClientIpFromRequest } from '../common/job-id.service';
import { extractJobIdFromRequest } from '../common/middleware/job-id.middleware';
import type { BootHandoff } from '../common/redis/boot-markers.schema';
import { BULLMQ_RESULTS_SERVICE } from '../composition/composition-tokens';
import { getApplicationConfig } from '../core/application.config';
import { isPlaceholder } from '../device-record/device-record.schema';
import { isResolveOutcome, ResolveOutcome, type ResolveResult } from '../device-record/device-record.service';
import { logError, logInfo, logWarning } from '../logger/logger.service';

import { apiDoc } from '../docs/api-doc.js';
import { IPXE_CHAIN_CALLER_BINDING, isAwaitingFirstBoot, type ChainCallerBindingPort } from './chain-caller-binding';
import { ChainRateLimitService } from './chain-rate-limit.service';
import {
  extractIdentifiers,
  sanitizeChainFacts,
  sanitizeChainIp,
  sanitizeChainJobId,
  sanitizeChainMac,
} from './chain.helpers';
import { chainUnreachableQuerySchema, ipxeChainBodySchema } from './chain.schema';
import { ChainService } from './chain.service';
import type { PendingDeviceFacts } from './chain.types';
import { IpxeServiceError } from './ipxe-errors';
import type { RenderRequest } from './ipxe-renderer.helpers';

export const IPXE_PENDING_DEVICE_REGISTRAR = Symbol('IpxePendingDeviceRegistrar');

const PROVISIONING_PHASE_STATUSES: ReadonlySet<string> = new Set(['provisioning', 'staged']);

function isProvisioningPhase(status: string | null | undefined): boolean {
  return typeof status === 'string' && PROVISIONING_PHASE_STATUSES.has(status.toLowerCase());
}

export type { PendingDeviceFacts } from './chain.types';

export type PendingDeviceRegistrar = (jobId: string, facts: PendingDeviceFacts) => Promise<boolean>;

export const IPXE_CHAIN_HIT_RECORDER = Symbol('IpxeChainHitRecorder');

export type ChainHitRecorder = (
  jobId: string,
  mac: string,
  deviceId: string | null,
  handoff: BootHandoff | null,
) => Promise<void>;

export const IPXE_GIVEUP_RECORDER = Symbol('IpxeGiveupRecorder');

export type GiveupRecorder = (jobId: string, mac: string, attempts: number) => Promise<void>;

const APP_CLASS_NAME = 'routes-chain';

apiDoc({
  method: 'post',
  path: '/api/chain',
  summary: 'Render the iPXE chain script for a booting device',
  form: { name: 'IpxeChainForm', schema: ipxeChainBodySchema },
  contentType: 'text/plain',
  responses: { 200: 'iPXE script', 400: 'Validation error', 403: 'Caller not bound to the MAC', 429: 'Rate limited' },
});
apiDoc({
  method: 'get',
  path: '/api/chain-unreachable',
  summary: 'Report that a device gave up chainloading',
  query: { name: 'ChainUnreachableQuery', schema: chainUnreachableQuerySchema },
  contentType: 'text/plain',
  responses: { 200: 'Recorded', 429: 'Rate limited' },
});

@Controller()
export class IpxeController {
  constructor(
    private readonly chain: ChainService,
    @Inject(IPXE_CHAIN_CALLER_BINDING)
    private readonly callerBinding: ChainCallerBindingPort,
    @Optional()
    @Inject(IPXE_PENDING_DEVICE_REGISTRAR)
    private readonly registerPendingDevice?: PendingDeviceRegistrar,
    @Optional()
    @Inject(BULLMQ_RESULTS_SERVICE)
    private readonly results?: ResultsService,
    @Optional()
    @Inject(IPXE_CHAIN_HIT_RECORDER)
    private readonly recordChainHit?: ChainHitRecorder,
    @Optional()
    @Inject(IPXE_GIVEUP_RECORDER)
    private readonly recordGiveup?: GiveupRecorder,
    @Optional()
    private readonly rateLimit?: ChainRateLimitService,
  ) {}

  // The chain endpoints are unauthenticated boot surfaces that write state on every call;
  // cap per-client-IP request rate before any write. Fail-open lives inside the limiter.
  private async enforceChainRateLimit(clientIp: string, jobId: string, reply: FastifyReply): Promise<boolean> {
    if (!this.rateLimit) return true;
    if (await this.rateLimit.check(clientIp, jobId)) return true;
    await logWarning(`iPXE chain rate limited for ${clientIp}`, { jobId, appClassName: APP_CLASS_NAME });
    reply.status(HttpStatus.TOO_MANY_REQUESTS).header('content-type', 'text/plain').send('rate limited');
    return false;
  }

  @Post('api/chain')
  async chainEndpoint(@Body() body: unknown, @Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    // job_id reaches the unescaped iPXE template sink; CR/LF would inject script.
    const jobId = sanitizeChainJobId(extractJobIdFromRequest(req));
    const clientIp = extractClientIpFromRequest(req.headers, req.ip ?? null);
    if (!(await this.enforceChainRateLimit(clientIp, jobId, reply))) return;

    try {
      const parsed = ipxeChainBodySchema.safeParse(body ?? {});
      if (!parsed.success) {
        await logError(`Validation error: ${parsed.error.message}`, { jobId, appClassName: APP_CLASS_NAME });
        reply
          .status(HttpStatus.BAD_REQUEST)
          .header('content-type', 'text/plain')
          .send(`Error: ${parsed.error.message}`);
        return;
      }
      const params = parsed.data;

      let ipmiInfo = '';
      if (params.ipmi_ip || params.ipmi_mac || params.ipmi_tag) {
        ipmiInfo = `, IPMI IP: ${params.ipmi_ip}, IPMI MAC: ${params.ipmi_mac}, IPMI Tag: ${params.ipmi_tag}`;
      }

      let smbiosInfo = '';
      if (params.board_serial || params.chassis_serial || params.system_uuid) {
        smbiosInfo =
          `, Manufacturer: ${params.manufacturer}, Board Serial: ${params.board_serial},` +
          ` Chassis Serial: ${params.chassis_serial}, UUID: ${params.system_uuid}`;
      }

      await logInfo(
        `iPXE chain: MAC: ${params.mac}, Platform: ${params.platform}, Arch: ${params.buildarch}, Serial: ${params.serial}${ipmiInfo}${smbiosInfo}`,
        { jobId, appClassName: APP_CLASS_NAME },
      );

      const stripLaaMacs = !getApplicationConfig().localSimulationEnabled;
      const claimedFacts = sanitizeChainFacts(params, { stripLaaMacs });

      const ipxeRequest: RenderRequest = {
        platform: params.platform,
        buildarch: params.buildarch,
        mac_address: claimedFacts.mac,
        retry_count: params.retry_count,
      };
      this.chain.validateRequest(ipxeRequest);

      // the address the zone controller saw is the one fact the caller cannot choose
      const pendingFacts: PendingDeviceFacts = { ...claimedFacts, ip: sanitizeChainIp(clientIp) };
      const identifiers = extractIdentifiers(pendingFacts);
      // the lease is held for the MAC the NIC used, whether or not the identity rules keep it
      const leaseMac = params.mac ? sanitizeChainMac(params.mac, false) : '';

      const caller = await this.callerBinding(
        { kind: 'named', route: 'chain', clientIp, mac: leaseMac, identifiers },
        jobId,
      );
      if (!caller.allowed) {
        await this.refuseChain(reply, ipxeRequest, jobId, await this.lookupKnownRecord(identifiers, jobId));
        return;
      }

      if (stripLaaMacs) {
        const droppedLaa: Record<string, string> = {};
        if (leaseMac && !pendingFacts.mac) droppedLaa.mac = leaseMac;
        const validRawIpmiMac = params.ipmi_mac ? sanitizeChainMac(params.ipmi_mac, false) : '';
        if (validRawIpmiMac && !pendingFacts.ipmi_mac) droppedLaa.ipmi_mac = validRawIpmiMac;
        if (Object.keys(droppedLaa).length > 0) {
          await logWarning(`Ignoring locally-administered MAC(s) on /api/chain: ${JSON.stringify(droppedLaa)}`, {
            jobId,
            appClassName: APP_CLASS_NAME,
          });
        }
      }

      // renderFacts feed the hub's placeholder atom; they never reach discovery:pending — the enrichment write below is what the commissioning grid reads.
      const renderFacts = {
        ip: pendingFacts.ip,
        ipmi_ip: pendingFacts.ipmi_ip,
        manufacturer: pendingFacts.manufacturer,
      };

      // Memoize per request so a single unknown boot consumes at most one sustained-budget token across render-on-miss and discovery:pending.
      let unknownWriteAllowed: boolean | null = null;
      const allowUnknownWrite = async (): Promise<boolean> => {
        if (unknownWriteAllowed !== null) return unknownWriteAllowed;
        unknownWriteAllowed = this.rateLimit ? await this.rateLimit.checkUnknownWrite(clientIp, jobId) : true;
        return unknownWriteAllowed;
      };

      const record = await this.chain.resolveRecord(
        identifiers,
        params.buildarch,
        jobId,
        renderFacts,
        allowUnknownWrite,
      );
      const deviceId = isResolveOutcome(record) ? null : record.id;

      // the device rendered for must be the one the caller is bound to, not only the MAC it named; an unbound
      // caller that the mode lets through has already been logged once
      if (caller.bound && !isResolveOutcome(record) && !isPlaceholder(record)) {
        const boundToRecord = await this.callerBinding(
          {
            kind: 'device',
            route: 'chain',
            clientIp,
            deviceId: record.id,
            awaitingFirstBoot: isAwaitingFirstBoot(record),
          },
          jobId,
        );
        if (!boundToRecord.allowed) {
          await this.refuseChain(reply, ipxeRequest, jobId, record);
          return;
        }
      }

      const hasIdentifier = Boolean(pendingFacts.mac || pendingFacts.system_uuid || pendingFacts.serial);
      const notYetRealDevice =
        record === ResolveOutcome.UNKNOWN || (!isResolveOutcome(record) && isPlaceholder(record));

      if (unknownWriteAllowed === false || (notYetRealDevice && hasIdentifier && !(await allowUnknownWrite()))) {
        await logWarning(`iPXE chain unknown-device rate limited for ${clientIp}`, {
          jobId,
          appClassName: APP_CLASS_NAME,
        });
        reply.status(HttpStatus.TOO_MANY_REQUESTS).header('content-type', 'text/plain').send('rate limited');
        return;
      }

      // the bare marker lands before the pending record so the hub never sees a pending device without its
      // chain hit; what the script handed the machine is known only after the render and is written then
      await this.recordChainMarker(jobId, pendingFacts.mac, deviceId, null);

      let pendingRegistered = false;
      if (hasIdentifier && notYetRealDevice && this.registerPendingDevice) {
        try {
          pendingRegistered = await this.registerPendingDevice(jobId, pendingFacts);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const identity = pendingFacts.mac || pendingFacts.system_uuid || pendingFacts.serial || '(none)';
          await logWarning(`discovery:pending write failed for ${identity}: ${message}`, {
            jobId,
            appClassName: APP_CLASS_NAME,
          });
        }
      }

      const served: { handoff: BootHandoff | null } = { handoff: null };
      const ipxeScript = await this.chain.renderForRecord(
        record,
        ipxeRequest,
        jobId,
        pendingRegistered,
        (handoff) => {
          served.handoff = handoff;
        },
        clientIp,
        caller.allowed,
      );
      if (served.handoff !== null) await this.recordChainMarker(jobId, pendingFacts.mac, deviceId, served.handoff);
      reply.status(HttpStatus.OK).header('content-type', 'text/plain').send(ipxeScript);
    } catch (error) {
      if (error instanceof IpxeServiceError) {
        await logError(`iPXE service error: ${error.message}`, { jobId, appClassName: APP_CLASS_NAME });
        reply.status(HttpStatus.BAD_REQUEST).header('content-type', 'text/plain').send(`Error: ${error.message}`);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      await logError(`Unexpected error in iPXE chain: ${message}`, { jobId, appClassName: APP_CLASS_NAME });
      reply
        .status(HttpStatus.INTERNAL_SERVER_ERROR)
        .header('content-type', 'text/plain')
        .send('Error: Unable to generate iPXE script');
    }
  }

  private async lookupKnownRecord(
    identifiers: Readonly<Record<string, string>>,
    jobId: string,
  ): Promise<ResolveResult | null> {
    try {
      return await this.chain.resolveByPointerOnly(identifiers, jobId);
    } catch (error) {
      await logWarning(`chain device lookup failed: ${getErrorMessage(error)}`, {
        jobId,
        appClassName: APP_CLASS_NAME,
      });
      return null;
    }
  }

  // An unbound caller still gets the credential-free script of an installed device, and nothing is written for it.
  private async refuseChain(
    reply: FastifyReply,
    request: RenderRequest,
    jobId: string,
    known: ResolveResult | null,
  ): Promise<void> {
    const diskBoot = known === null ? null : await this.chain.renderDiskBootOnly(known, request, jobId);
    if (diskBoot !== null) {
      reply.status(HttpStatus.OK).header('content-type', 'text/plain').send(diskBoot);
      return;
    }
    reply.status(HttpStatus.FORBIDDEN).header('content-type', 'text/plain').send('forbidden');
  }

  private async recordChainMarker(
    jobId: string,
    mac: string,
    deviceId: string | null,
    handoff: BootHandoff | null,
  ): Promise<void> {
    if (!mac || !this.recordChainHit) return;
    try {
      await this.recordChainHit(jobId, mac, deviceId, handoff);
    } catch (error) {
      await logWarning(`ipxe:chain marker write failed for ${mac}: ${getErrorMessage(error)}`, {
        jobId,
        appClassName: APP_CLASS_NAME,
      });
    }
  }

  @Get('api/chain-unreachable')
  async chainUnreachable(
    @Query() query: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const jobId = extractJobIdFromRequest(req);
    const clientIp = extractClientIpFromRequest(req.headers, req.ip ?? null);
    if (!(await this.enforceChainRateLimit(clientIp, jobId, reply))) return;
    const parsed = chainUnreachableQuerySchema.safeParse(query ?? {});
    const mac = parsed.success ? parsed.data.mac : '';
    const attempts = parsed.success ? parsed.data.attempts : 0;
    await logWarning(`iPXE chainload unreachable: MAC ${mac || '(unknown)'} gave up after ${attempts} attempts`, {
      jobId,
      appClassName: APP_CLASS_NAME,
    });

    // a beacon is fire-and-forget: an unbound caller gets the same answer and nothing is written
    const boundMac = mac ? sanitizeChainMac(mac, false) : '';
    const identifiers = boundMac ? { mac: boundMac } : {};
    const caller = mac
      ? await this.callerBinding(
          { kind: 'named', route: 'chain-unreachable', clientIp, mac: boundMac, identifiers },
          jobId,
        )
      : null;
    if (caller !== null && !caller.allowed) {
      reply.status(HttpStatus.OK).header('content-type', 'text/plain').send('ok');
      return;
    }

    if (mac && this.recordGiveup) {
      try {
        await this.recordGiveup(jobId, mac, attempts);
      } catch (error) {
        await logWarning(`ipxe:giveup marker write failed for ${mac}: ${getErrorMessage(error)}`, {
          jobId,
          appClassName: APP_CLASS_NAME,
        });
      }
    }

    if (mac && this.results) {
      try {
        const record = await this.chain.resolveByPointerOnly({ mac }, jobId);
        if (!isResolveOutcome(record) && isProvisioningPhase(record.status) && record.last_job_id) {
          await this.results.enqueueResult({
            planId: record.last_job_id,
            stepName: 'ipxe_chainload',
            status: 'failed',
            deviceId: record.id,
            eventType: 'job_failed',
            actionType: 'provision',
            error: `iPXE chainload unreachable: gave up after ${attempts} attempts`,
            metadata: { source: 'ipxe_give_up_beacon', attempts },
          });
        }
      } catch (error) {
        await logWarning(`give-up beacon signal failed: ${getErrorMessage(error)}`, {
          jobId,
          appClassName: APP_CLASS_NAME,
        });
      }
    }

    reply.status(HttpStatus.OK).header('content-type', 'text/plain').send('ok');
  }
}
