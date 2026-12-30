import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

import { type CaptureSessionRecord, captureSessionRecordSchema } from '@repo/hub-zctrl-protocol';
import { LifecycleJobRecord, TERMINAL_PHASES } from '@repo/lifecycle';
import { z } from 'zod';

import { isUserBanned } from '../auth/identity-guards';
import { getErrorMessage } from '../common/error-utils';
import { DeploymentRecord } from '../deployments/deployment.record';
import type { EventLogService } from '../event-log/event-log.service';
import type { EventLogWrite } from '../event-log/event-log.types';
import type { PrismaClient } from '../prisma/prisma.client';

export const CAPTURE_STARTED_KEY = 'device.bios-capture-started';
export const CAPTURE_ENDED_KEY = 'device.bios-capture-ended';

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const startArgsSchema = z
  .object({
    operator: z.string().email(),
    device: z.string().uuid(),
    consent: z.string(),
    reason: z.string().trim().min(10),
    captureSet: captureSessionRecordSchema.shape.captureSet,
    wedgeRisk: z.string().optional(),
    organization: z.string().uuid().optional(),
  })
  .strict();

export const endArgsSchema = z
  .object({
    operator: z.string().email(),
    outcome: z.enum(['restored', 'notRestored', 'aborted']),
    startSha256: sha256Schema.optional(),
    endSha256: sha256Schema.optional(),
  })
  .strict();

export type StartArgs = z.infer<typeof startArgsSchema>;
export type EndArgs = z.infer<typeof endArgsSchema>;

export interface CaptureDevice {
  readonly id: string;
  readonly name: string;
  readonly deleted: boolean;
  readonly isServer: boolean;
  readonly systemSerial: string | null;
  readonly systemUuid: string | null;
}

export interface CaptureOperator {
  readonly userId: string;
  readonly email: string;
  readonly banned: boolean;
  readonly banExpires: Date | null;
  readonly operatorOrganizationIds: readonly string[];
}

export interface CaptureSessionRows {
  readonly started: boolean;
  readonly ended: boolean;
}

export interface CaptureSessionStore {
  findDevice(deviceId: string): Promise<CaptureDevice | null>;
  findOperator(email: string): Promise<CaptureOperator | null>;
  hasActiveDeployment(deviceId: string): Promise<boolean>;
  nonTerminalJobIds(deviceId: string): Promise<string[]>;
  sessionRows(deviceId: string, sessionId: string): Promise<CaptureSessionRows>;
}

export interface CaptureSessionDeps {
  readonly store: CaptureSessionStore;
  readonly events: Pick<EventLogService, 'record'>;
  readonly now: () => Date;
  readonly newSessionId: () => string;
}

export type CaptureRefusal =
  | 'operatorUnknown'
  | 'operatorBanned'
  | 'operatorMismatch'
  | 'notInstanceOperator'
  | 'organizationAmbiguous'
  | 'deviceUnknown'
  | 'deviceDeleted'
  | 'notServer'
  | 'consentMismatch'
  | 'wedgeConsentMismatch'
  | 'deviceRented'
  | 'deviceBusy'
  | 'sessionUnknown'
  | 'sessionEnded';

export interface Refused {
  readonly status: 'refused';
  readonly reason: CaptureRefusal;
  readonly detail: string;
}

export type StartResult = { readonly status: 'started'; readonly record: CaptureSessionRecord } | Refused;
export type EndResult = { readonly status: 'ended' } | Refused;

interface ResolvedOperator {
  readonly status: 'resolved';
  readonly operator: CaptureOperator;
  readonly organizationId: string;
}

interface EventContext {
  readonly operator: CaptureOperator;
  readonly organizationId: string;
  readonly deviceId: string;
  readonly deviceName: string | null;
  readonly sessionId: string;
}

type EventMetadata = Readonly<Record<string, string | boolean | null>>;

function refused(reason: CaptureRefusal, detail: string): Refused {
  return { status: 'refused', reason, detail };
}

function captureEvent(
  stage: 'started' | 'ended',
  outcome: 'SUCCEEDED' | 'FAILED' | 'DENIED',
  context: EventContext,
  metadata: EventMetadata,
  errorCode: string | null,
): EventLogWrite {
  return {
    organizationId: context.organizationId,
    tier: 'EVIDENCE',
    durability: stage === 'ended' && outcome !== 'DENIED' ? 'POST_COMMIT' : 'ATOMIC',
    resource: 'device',
    action: `bios-capture-${stage}`,
    actionKey: stage === 'started' ? CAPTURE_STARTED_KEY : CAPTURE_ENDED_KEY,
    actorType: 'ADMIN',
    actorId: context.operator.userId,
    actorLabel: context.operator.email,
    apiKeyId: null,
    apiKeyLabel: null,
    targetId: context.deviceId,
    targetLabel: context.deviceName,
    outcome,
    errorCode,
    requestId: context.sessionId,
    method: null,
    path: null,
    ipAddress: null,
    userAgent: null,
    metadata: {
      ...metadata,
      triggeredBy: context.operator.userId,
      triggeredByEmail: context.operator.email,
      organizationId: context.organizationId,
    },
  };
}

async function resolveOperator(
  email: string,
  organization: string | undefined,
  store: CaptureSessionStore,
  now: Date,
): Promise<ResolvedOperator | Refused> {
  const operator = await store.findOperator(email);
  if (operator === null) return refused('operatorUnknown', `no user ${email}`);
  if (isUserBanned(operator, now)) return refused('operatorBanned', `${email} is banned`);
  const organizations = operator.operatorOrganizationIds;
  if (organizations.length === 0) {
    return refused('notInstanceOperator', `${email} belongs to no instance-operator organization`);
  }
  if (organization !== undefined) {
    return organizations.includes(organization)
      ? { status: 'resolved', operator, organizationId: organization }
      : refused('notInstanceOperator', `${email} is not a member of instance-operator organization ${organization}`);
  }
  if (organizations.length > 1) {
    return refused(
      'organizationAmbiguous',
      `${email} belongs to ${organizations.length} instance-operator organizations; pass --organization`,
    );
  }
  return { status: 'resolved', operator, organizationId: organizations[0] };
}

export async function startCaptureSession(args: StartArgs, deps: CaptureSessionDeps): Promise<StartResult> {
  const resolved = await resolveOperator(args.operator, args.organization, deps.store, deps.now());
  if (resolved.status === 'refused') return resolved;
  const device = await deps.store.findDevice(args.device);
  const context: EventContext = {
    operator: resolved.operator,
    organizationId: resolved.organizationId,
    deviceId: args.device,
    deviceName: device?.name ?? null,
    sessionId: deps.newSessionId(),
  };
  const requested = { captureSet: args.captureSet, reason: args.reason };
  const deny = async (reason: CaptureRefusal, detail: string): Promise<Refused> => {
    const metadata: EventMetadata = { ...requested, wedgeRiskAccepted: false };
    await deps.events.record(captureEvent('started', 'DENIED', context, metadata, `bios-capture-${reason}`));
    return refused(reason, detail);
  };
  if (device === null) return deny('deviceUnknown', `no device ${args.device}`);
  if (device.deleted) return deny('deviceDeleted', `device ${device.name} is deleted`);
  if (!device.isServer) return deny('notServer', `device ${device.name} has no Server row`);
  if (args.consent.trim() !== device.name) return deny('consentMismatch', 'type the device name exactly as --consent');
  const wedgeRiskAccepted = args.wedgeRisk?.trim() === device.name;
  if (args.wedgeRisk !== undefined && !wedgeRiskAccepted) {
    return deny('wedgeConsentMismatch', 'type the device name exactly as --wedge-risk');
  }
  if (await deps.store.hasActiveDeployment(device.id)) {
    return deny('deviceRented', `device ${device.name} holds an active deployment`);
  }
  const busy = await deps.store.nonTerminalJobIds(device.id);
  if (busy.length > 0) {
    return deny('deviceBusy', `device ${device.name} has non-terminal lifecycle jobs: ${busy.join(', ')}`);
  }
  // parsed before the row, so that a record the schema refuses leaves no SUCCEEDED row
  const record = captureSessionRecordSchema.parse({
    version: 1,
    sessionId: context.sessionId,
    deviceId: device.id,
    deviceName: device.name,
    systemSerial: device.systemSerial,
    systemUuid: device.systemUuid,
    operatorEmail: resolved.operator.email,
    organizationId: resolved.organizationId,
    captureSet: args.captureSet,
    wedgeRiskAccepted,
    startedAt: deps.now().toISOString(),
  });
  await deps.events.record(captureEvent('started', 'SUCCEEDED', context, { ...requested, wedgeRiskAccepted }, null));
  return { status: 'started', record };
}

// the file is reserved before any row and filled only after the SUCCEEDED row: a complete file is what lets the capture kit run
export async function startCaptureSessionWithFile(
  args: StartArgs,
  deps: CaptureSessionDeps,
  reserve: () => SessionFileReservation,
): Promise<StartResult> {
  const reservation = reserve();
  let result: StartResult;
  try {
    result = await startCaptureSession(args, deps);
  } catch (error) {
    reservation.release();
    throw error;
  }
  if (result.status === 'refused') {
    reservation.release();
    return result;
  }
  try {
    reservation.write(result.record);
  } catch (error) {
    reservation.release();
    const { sessionId, deviceId } = result.record;
    throw new Error(
      `session ${sessionId} has its SUCCEEDED ${CAPTURE_STARTED_KEY} row (requestId ${sessionId}, device ${deviceId}), ` +
        `but its session file ${reservation.path} could not be written: ${getErrorMessage(error)}. ` +
        `The session cannot be ended without that file. Its record is ${JSON.stringify(result.record)}`,
      { cause: error },
    );
  }
  return result;
}

export async function endCaptureSession(
  args: EndArgs,
  session: CaptureSessionRecord,
  deps: CaptureSessionDeps,
): Promise<EndResult> {
  if (args.operator.toLowerCase() !== session.operatorEmail.toLowerCase()) {
    return refused('operatorMismatch', `session ${session.sessionId} belongs to ${session.operatorEmail}`);
  }
  const resolved = await resolveOperator(args.operator, session.organizationId, deps.store, deps.now());
  if (resolved.status === 'refused') return resolved;
  const rows = await deps.store.sessionRows(session.deviceId, session.sessionId);
  if (!rows.started) return refused('sessionUnknown', `no started row for session ${session.sessionId}`);
  if (rows.ended) return refused('sessionEnded', `session ${session.sessionId} already ended`);
  const restored = args.outcome === 'restored';
  const context: EventContext = {
    operator: resolved.operator,
    organizationId: resolved.organizationId,
    deviceId: session.deviceId,
    deviceName: session.deviceName,
    sessionId: session.sessionId,
  };
  await deps.events.record(
    captureEvent(
      'ended',
      restored ? 'SUCCEEDED' : 'FAILED',
      context,
      {
        captureSet: session.captureSet,
        outcome: args.outcome,
        startAttributesSha256: args.startSha256 ?? null,
        endAttributesSha256: args.endSha256 ?? null,
      },
      restored ? null : `bios-capture-${args.outcome}`,
    ),
  );
  return { status: 'ended' };
}

export interface SessionFileReservation {
  readonly path: string;
  write(record: CaptureSessionRecord): void;
  release(): void;
}

export function reserveSessionFile(path: string): SessionFileReservation {
  let fd: number;
  try {
    // exclusive create refuses an existing file and never follows a symlink at the path
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`${path} exists; every session gets a new session file`, { cause: error });
    }
    throw error;
  }
  const created = fstatSync(fd);
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    closeSync(fd);
  };
  return {
    path,
    write(record) {
      writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
      fsyncSync(fd);
      close();
    },
    release() {
      try {
        close();
        const current = lstatSync(path, { throwIfNoEntry: false });
        // unlink only the file this run created, not one that took its path since
        if (current !== undefined && current.ino === created.ino && current.dev === created.dev) unlinkSync(path);
      } catch (error) {
        process.stderr.write(
          `[bios-capture-session] could not remove the reserved session file ${path}: ${getErrorMessage(error)}\n`,
        );
      }
    },
  };
}

export function readSessionFile(path: string): CaptureSessionRecord {
  const text = readFileSync(path, 'utf8');
  try {
    return captureSessionRecordSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(`${path} is not a session record: ${getErrorMessage(error)}`, { cause: error });
  }
}

type CaptureGuards = Pick<CaptureSessionStore, 'hasActiveDeployment' | 'nonTerminalJobIds'>;

export function recordCaptureGuards(): CaptureGuards {
  return {
    hasActiveDeployment: async (deviceId) =>
      (await DeploymentRecord.findOneUnscoped({ where: { endDate: null, server: { deviceId } } })) !== null,
    nonTerminalJobIds: async (deviceId) => {
      const jobs: LifecycleJobRecord[] = await LifecycleJobRecord.findManyUnscoped({
        where: { deviceId, phase: { notIn: [...TERMINAL_PHASES] } },
      });
      return jobs.map((job) => job.data.id);
    },
  };
}

export function prismaCaptureSessionStore(
  prisma: Pick<PrismaClient, 'device' | 'user' | 'member' | 'eventLog'>,
): Omit<CaptureSessionStore, keyof CaptureGuards> {
  return {
    // raw read: BaremetalRecord pins role and deletedAt, which would merge the unknown, deleted and non-server refusals
    findDevice: async (deviceId) => {
      const row = await prisma.device.findUnique({
        where: { id: deviceId },
        select: {
          id: true,
          name: true,
          deletedAt: true,
          systemSerial: true,
          systemUuid: true,
          server: { select: { id: true } },
        },
      });
      if (row === null) return null;
      return {
        id: row.id,
        name: row.name,
        deleted: row.deletedAt !== null,
        isServer: row.server !== null,
        systemSerial: row.systemSerial,
        systemUuid: row.systemUuid,
      };
    },
    findOperator: async (email) => {
      const user = await prisma.user.findUnique({
        where: { email },
        select: { id: true, email: true, banned: true, banExpires: true },
      });
      if (user === null) return null;
      const memberships = await prisma.member.findMany({
        where: { userId: user.id, deletedAt: null, organization: { isInstanceOperator: true } },
        select: { organizationId: true },
      });
      return {
        userId: user.id,
        email: user.email,
        banned: user.banned,
        banExpires: user.banExpires,
        operatorOrganizationIds: memberships.map((membership) => membership.organizationId),
      };
    },
    sessionRows: async (deviceId, sessionId) => {
      const rows = await prisma.eventLog.findMany({
        where: {
          targetId: deviceId,
          requestId: sessionId,
          actionKey: { in: [CAPTURE_STARTED_KEY, CAPTURE_ENDED_KEY] },
        },
        select: { actionKey: true, outcome: true },
      });
      return {
        started: rows.some((row) => row.actionKey === CAPTURE_STARTED_KEY && row.outcome === 'SUCCEEDED'),
        ended: rows.some((row) => row.actionKey === CAPTURE_ENDED_KEY),
      };
    },
  };
}
