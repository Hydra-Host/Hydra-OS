import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ActiveRecordRegistry } from '@repo/active-record';
import { JobType, LifecycleJobPhase, RequestSource } from '@repo/database';
import { type CaptureSessionRecord, captureSessionRecordSchema } from '@repo/hub-zctrl-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EventLogWrite } from '../../event-log/event-log.types';
import {
  CAPTURE_ENDED_KEY,
  CAPTURE_STARTED_KEY,
  type CaptureDevice,
  type CaptureOperator,
  type CaptureSessionDeps,
  type CaptureSessionStore,
  endArgsSchema,
  endCaptureSession,
  prismaCaptureSessionStore,
  readSessionFile,
  recordCaptureGuards,
  reserveSessionFile,
  type SessionFileReservation,
  type StartArgs,
  startArgsSchema,
  startCaptureSession,
  startCaptureSessionWithFile,
} from '../bios-capture-session.helpers';

const DEVICE_ID = '7d4f1f0e-0c4e-4d55-9b7c-1f1e2d3c4b5a';
const ORG_ID = '1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b';
const OTHER_ORG_ID = '2c3d4e5f-6071-4829-9bac-1d2e3f4a5b6c';
const SESSION_ID = '0f9e8d7c-6b5a-4493-8271-605f4e3d2c1b';
const NOW = new Date('2026-11-16T15:00:00.000Z');
const BEFORE_NOW = new Date(NOW.getTime() - 1000);
const AFTER_NOW = new Date(NOW.getTime() + 1000);

const DEVICE: CaptureDevice = {
  id: DEVICE_ID,
  name: 'capture-bench-01',
  deleted: false,
  isServer: true,
  systemSerial: 'S211X0001',
  systemUuid: null,
};
const OPERATOR: CaptureOperator = {
  userId: 'user-1',
  email: 'operator@example.test',
  banned: false,
  banExpires: null,
  operatorOrganizationIds: [ORG_ID],
};
const START: StartArgs = {
  operator: 'operator@example.test',
  device: DEVICE_ID,
  consent: 'capture-bench-01',
  reason: 'H1w virtualization capture on the bench host',
  captureSet: 'virtualization',
};
const RECORD: CaptureSessionRecord = {
  version: 1,
  sessionId: SESSION_ID,
  deviceId: DEVICE_ID,
  deviceName: 'capture-bench-01',
  systemSerial: 'S211X0001',
  systemUuid: null,
  operatorEmail: 'operator@example.test',
  organizationId: ORG_ID,
  captureSet: 'virtualization',
  wedgeRiskAccepted: false,
  startedAt: '2026-11-16T15:00:00.000Z',
};

function store(overrides: Partial<CaptureSessionStore> = {}): CaptureSessionStore {
  return {
    findDevice: () => Promise.resolve(DEVICE),
    findOperator: () => Promise.resolve(OPERATOR),
    hasActiveDeployment: () => Promise.resolve(false),
    nonTerminalJobIds: () => Promise.resolve([]),
    sessionRows: () => Promise.resolve({ started: true, ended: false }),
    ...overrides,
  };
}

function deps(overrides: Partial<CaptureSessionStore> = {}) {
  const record = vi.fn<(write: EventLogWrite) => Promise<void>>().mockResolvedValue(undefined);
  const value: CaptureSessionDeps = {
    store: store(overrides),
    events: { record },
    now: () => NOW,
    newSessionId: () => SESSION_ID,
  };
  return { value, record };
}

describe('bios capture session', () => {
  it('starts a session with one ATOMIC EVIDENCE row and returns a parseable record', async () => {
    const { value, record } = deps();
    const result = await startCaptureSession(START, value);
    expect(result).toEqual({ status: 'started', record: RECORD });
    expect(captureSessionRecordSchema.parse(RECORD)).toEqual(RECORD);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      organizationId: ORG_ID,
      tier: 'EVIDENCE',
      durability: 'ATOMIC',
      resource: 'device',
      action: 'bios-capture-started',
      actionKey: CAPTURE_STARTED_KEY,
      actorType: 'ADMIN',
      actorId: 'user-1',
      actorLabel: 'operator@example.test',
      targetId: DEVICE_ID,
      targetLabel: 'capture-bench-01',
      outcome: 'SUCCEEDED',
      requestId: SESSION_ID,
      metadata: {
        captureSet: 'virtualization',
        reason: 'H1w virtualization capture on the bench host',
        wedgeRiskAccepted: false,
        triggeredBy: 'user-1',
        triggeredByEmail: 'operator@example.test',
        organizationId: ORG_ID,
      },
    });
  });

  it('refuses a rented device and records the denial', async () => {
    const { value, record } = deps({ hasActiveDeployment: () => Promise.resolve(true) });
    const result = await startCaptureSession(START, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'deviceRented' });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ outcome: 'DENIED', errorCode: 'bios-capture-deviceRented' });
  });

  it('refuses a device with a non-terminal lifecycle job and names the job', async () => {
    const { value, record } = deps({ nonTerminalJobIds: () => Promise.resolve(['job-7']) });
    const result = await startCaptureSession(START, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'deviceBusy' });
    expect(result.status === 'refused' ? result.detail : '').toContain('job-7');
    expect(record.mock.calls[0][0]).toMatchObject({ outcome: 'DENIED' });
  });

  it('refuses a consent phrase that is not the device name and records the denial', async () => {
    const { value, record } = deps();
    const result = await startCaptureSession({ ...START, consent: 'capture-bench-02' }, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'consentMismatch' });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ outcome: 'DENIED', errorCode: 'bios-capture-consentMismatch' });
  });

  it('refuses a consent phrase that is the device id or a case variant of the name', async () => {
    const { value } = deps();
    for (const consent of [DEVICE_ID, 'Capture-Bench-01', '']) {
      expect(await startCaptureSession({ ...START, consent }, value)).toMatchObject({
        status: 'refused',
        reason: 'consentMismatch',
      });
    }
  });

  it.each([
    ['an unknown operator', { findOperator: () => Promise.resolve(null) }, 'operatorUnknown'],
    ['a banned operator', { findOperator: () => Promise.resolve({ ...OPERATOR, banned: true }) }, 'operatorBanned'],
    [
      'an operator whose ban expires later',
      { findOperator: () => Promise.resolve({ ...OPERATOR, banned: true, banExpires: AFTER_NOW }) },
      'operatorBanned',
    ],
    [
      'an operator in two instance-operator organizations who names none',
      { findOperator: () => Promise.resolve({ ...OPERATOR, operatorOrganizationIds: [ORG_ID, OTHER_ORG_ID] }) },
      'organizationAmbiguous',
    ],
  ] satisfies [string, Partial<CaptureSessionStore>, string][])(
    'refuses %s before it reads the device and writes no row',
    async (_name, overrides, reason) => {
      const findDevice = vi.fn<CaptureSessionStore['findDevice']>().mockResolvedValue(DEVICE);
      const { value, record } = deps({ ...overrides, findDevice });
      expect(await startCaptureSession(START, value)).toMatchObject({ status: 'refused', reason });
      expect(findDevice).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['has expired', BEFORE_NOW],
    ['expires at this instant', NOW],
  ] satisfies [string, Date][])('starts a session for an operator whose ban %s', async (_name, banExpires) => {
    const { value } = deps({ findOperator: () => Promise.resolve({ ...OPERATOR, banned: true, banExpires }) });
    expect(await startCaptureSession(START, value)).toMatchObject({ status: 'started' });
  });

  it('refuses a named organization that the operator is not a member of', async () => {
    const { value, record } = deps();
    const result = await startCaptureSession({ ...START, organization: OTHER_ORG_ID }, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'notInstanceOperator' });
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown device', null, 'deviceUnknown', null],
    ['a deleted device', { ...DEVICE, deleted: true }, 'deviceDeleted', 'capture-bench-01'],
    ['a device without a Server row', { ...DEVICE, isServer: false }, 'notServer', 'capture-bench-01'],
  ] satisfies [string, CaptureDevice | null, string, string | null][])(
    'refuses %s with one DENIED row and no guard read',
    async (_name, device, reason, targetLabel) => {
      const hasActiveDeployment = vi.fn<CaptureSessionStore['hasActiveDeployment']>().mockResolvedValue(false);
      const { value, record } = deps({ findDevice: () => Promise.resolve(device), hasActiveDeployment });
      expect(await startCaptureSession(START, value)).toMatchObject({ status: 'refused', reason });
      expect(hasActiveDeployment).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0][0]).toMatchObject({
        outcome: 'DENIED',
        errorCode: `bios-capture-${reason}`,
        targetId: DEVICE_ID,
        targetLabel,
      });
    },
  );

  it('never writes a SUCCEEDED row or returns a record when any guard refuses', async () => {
    const refusing: Partial<CaptureSessionStore>[] = [
      { findOperator: () => Promise.resolve(null) },
      { findOperator: () => Promise.resolve({ ...OPERATOR, banned: true }) },
      { findOperator: () => Promise.resolve({ ...OPERATOR, operatorOrganizationIds: [] }) },
      { findDevice: () => Promise.resolve(null) },
      { findDevice: () => Promise.resolve({ ...DEVICE, deleted: true }) },
      { findDevice: () => Promise.resolve({ ...DEVICE, isServer: false }) },
      { findDevice: () => Promise.resolve({ ...DEVICE, name: 'another-host' }) },
      { hasActiveDeployment: () => Promise.resolve(true) },
      { nonTerminalJobIds: () => Promise.resolve(['job-7']) },
    ];
    for (const overrides of refusing) {
      const { value, record } = deps(overrides);
      expect(await startCaptureSession(START, value)).toMatchObject({ status: 'refused' });
      expect(record.mock.calls.filter(([write]) => write.outcome !== 'DENIED')).toEqual([]);
    }
  });

  it('writes no record and no further row when the start row cannot be written', async () => {
    const { value, record } = deps();
    record.mockRejectedValue(new Error('insert failed'));
    await expect(startCaptureSession(START, value)).rejects.toThrow('insert failed');
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('writes no row when the session record does not parse', async () => {
    const { value, record } = deps();
    await expect(startCaptureSession({ ...START, captureSet: 'Not Kebab' }, value)).rejects.toThrow();
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses an operator outside an instance-operator organization without writing a row', async () => {
    const { value, record } = deps({ findOperator: () => Promise.resolve({ ...OPERATOR, operatorOrganizationIds: [] }) });
    const result = await startCaptureSession(START, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'notInstanceOperator' });
    expect(record).not.toHaveBeenCalled();
  });

  it('accepts the wedge risk only when the second phrase is the device name', async () => {
    const { value, record } = deps();
    expect(await startCaptureSession({ ...START, wedgeRisk: 'yes' }, value)).toMatchObject({
      status: 'refused',
      reason: 'wedgeConsentMismatch',
    });
    expect(record.mock.calls[0][0]).toMatchObject({
      outcome: 'DENIED',
      errorCode: 'bios-capture-wedgeConsentMismatch',
      metadata: { wedgeRiskAccepted: false },
    });
    expect(await startCaptureSession({ ...START, wedgeRisk: 'capture-bench-01' }, value)).toMatchObject({
      status: 'started',
      record: { wedgeRiskAccepted: true },
    });
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1][0]).toMatchObject({ outcome: 'SUCCEEDED', metadata: { wedgeRiskAccepted: true } });
  });

  it.each([
    ['a consent mismatch', { consent: 'capture-bench-02' }, {}, 'consentMismatch'],
    ['a rented device', {}, { hasActiveDeployment: () => Promise.resolve(true) }, 'deviceRented'],
  ] satisfies [string, Partial<StartArgs>, Partial<CaptureSessionStore>, string][])(
    'records no accepted wedge risk in the denial of %s with a valid wedge phrase',
    async (_name, args, overrides, reason) => {
      const { value, record } = deps(overrides);
      const result = await startCaptureSession({ ...START, wedgeRisk: 'capture-bench-01', ...args }, value);
      expect(result).toMatchObject({ status: 'refused', reason });
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0][0]).toMatchObject({
        outcome: 'DENIED',
        errorCode: `bios-capture-${reason}`,
        metadata: { wedgeRiskAccepted: false },
      });
    },
  );

  it('ends a session that was not restored with a FAILED POST_COMMIT row', async () => {
    const { value, record } = deps();
    const result = await endCaptureSession(
      { operator: 'operator@example.test', outcome: 'notRestored', startSha256: 'a'.repeat(64) },
      RECORD,
      value,
    );
    expect(result).toEqual({ status: 'ended' });
    expect(record.mock.calls[0][0]).toMatchObject({
      actionKey: CAPTURE_ENDED_KEY,
      durability: 'POST_COMMIT',
      outcome: 'FAILED',
      errorCode: 'bios-capture-notRestored',
      requestId: SESSION_ID,
      metadata: { outcome: 'notRestored', startAttributesSha256: 'a'.repeat(64), endAttributesSha256: null },
    });
  });

  it('refuses to end a session twice', async () => {
    const { value, record } = deps({ sessionRows: () => Promise.resolve({ started: true, ended: true }) });
    const result = await endCaptureSession({ operator: 'operator@example.test', outcome: 'restored' }, RECORD, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'sessionEnded' });
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses an end by another operator before it reads anything', async () => {
    const findOperator = vi.fn<CaptureSessionStore['findOperator']>().mockResolvedValue(OPERATOR);
    const { value, record } = deps({ findOperator });
    const result = await endCaptureSession({ operator: 'someone@example.test', outcome: 'restored' }, RECORD, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'operatorMismatch' });
    expect(findOperator).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses to end a session that has no started row', async () => {
    const { value, record } = deps({ sessionRows: () => Promise.resolve({ started: false, ended: false }) });
    const result = await endCaptureSession({ operator: 'operator@example.test', outcome: 'restored' }, RECORD, value);
    expect(result).toMatchObject({ status: 'refused', reason: 'sessionUnknown' });
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    ['is banned since the start', { ...OPERATOR, banned: true }, 'operatorBanned'],
    ['has a ban that expires later', { ...OPERATOR, banned: true, banExpires: AFTER_NOW }, 'operatorBanned'],
    ['left the organization of the session', { ...OPERATOR, operatorOrganizationIds: [OTHER_ORG_ID] }, 'notInstanceOperator'],
  ] satisfies [string, CaptureOperator, string][])(
    'refuses an end by an operator who %s',
    async (_name, operator, reason) => {
      const { value, record } = deps({ findOperator: () => Promise.resolve(operator) });
      const result = await endCaptureSession({ operator: 'operator@example.test', outcome: 'restored' }, RECORD, value);
      expect(result).toMatchObject({ status: 'refused', reason });
      expect(record).not.toHaveBeenCalled();
    },
  );

  it('ends a session for an operator whose ban has expired', async () => {
    const operator = { ...OPERATOR, banned: true, banExpires: BEFORE_NOW };
    const { value } = deps({ findOperator: () => Promise.resolve(operator) });
    const result = await endCaptureSession({ operator: 'operator@example.test', outcome: 'restored' }, RECORD, value);
    expect(result).toEqual({ status: 'ended' });
  });

  it('ends a restored session with a SUCCEEDED row and no error code', async () => {
    const { value, record } = deps();
    await endCaptureSession({ operator: 'operator@example.test', outcome: 'restored' }, RECORD, value);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ actionKey: CAPTURE_ENDED_KEY, outcome: 'SUCCEEDED', errorCode: null });
  });

  it('reads the active deployment and non-terminal jobs through the unscoped records', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'deployment-1',
      nickname: '',
      customIpxeScript: false,
      startDate: NOW,
      endDate: null,
      createdAt: NOW,
      updatedAt: null,
      type: 'SELF_SERVICE',
      serverId: 'server-1',
      reservationId: null,
      scheduledInterruptionTime: null,
      isLocked: false,
      diskEncryptionEnabled: false,
      deployerId: 'user-2',
      customerId: 'org-2',
      baseLayerId: null,
      rescueLayerId: null,
      deploymentProjectId: null,
    });
    const findMany = vi.fn().mockResolvedValue([
      {
        id: 'job-7',
        jobType: JobType.Provision,
        phase: LifecycleJobPhase.RUNNING,
        payload: {},
        deviceId: DEVICE_ID,
        deploymentId: null,
        organizationId: null,
        source: RequestSource.UI,
        performedBy: null,
        scheduledAt: null,
        dispatchedAt: null,
        phoneHomeDeadline: null,
        linkedJobId: null,
        deferredBy: null,
        error: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);
    ActiveRecordRegistry.configureForTest({ deployment: { findFirst }, lifecycleJob: { findMany } }, null);
    const guards = recordCaptureGuards();
    expect(await guards.hasActiveDeployment(DEVICE_ID)).toBe(true);
    expect(await guards.nonTerminalJobIds(DEVICE_ID)).toEqual(['job-7']);
    expect(findFirst).toHaveBeenCalledWith({ where: { endDate: null, server: { deviceId: DEVICE_ID } } });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        deviceId: DEVICE_ID,
        phase: { notIn: [LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED] },
      },
    });
  });

  it('counts only instance-operator memberships that are not deleted', async () => {
    const user = { id: 'user-1', email: 'operator@example.test', banned: false, banExpires: null };
    const findUnique = vi.fn().mockResolvedValue(user);
    const findMany = vi.fn().mockResolvedValue([{ organizationId: ORG_ID }]);
    ActiveRecordRegistry.configureForTest({ user: { findUnique }, member: { findMany } }, null);
    const operator = await prismaCaptureSessionStore(ActiveRecordRegistry.client).findOperator('operator@example.test');
    expect(operator).toEqual(OPERATOR);
    expect(findUnique).toHaveBeenCalledWith({
      where: { email: 'operator@example.test' },
      select: { id: true, email: true, banned: true, banExpires: true },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', deletedAt: null, organization: { isInstanceOperator: true } },
      select: { organizationId: true },
    });
  });

  it('reads a soft-deleted device and a device without a Server row as such', async () => {
    const row = { id: DEVICE_ID, name: 'capture-bench-01', systemSerial: 'S211X0001', systemUuid: null };
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...row, deletedAt: NOW, server: { id: 'server-1' } })
      .mockResolvedValueOnce({ ...row, deletedAt: null, server: null })
      .mockResolvedValueOnce({ ...row, deletedAt: null, server: { id: 'server-1' } });
    ActiveRecordRegistry.configureForTest({ device: { findUnique } }, null);
    const captureStore = prismaCaptureSessionStore(ActiveRecordRegistry.client);
    expect(await captureStore.findDevice(DEVICE_ID)).toBeNull();
    expect(await captureStore.findDevice(DEVICE_ID)).toMatchObject({ deleted: true, isServer: true });
    expect(await captureStore.findDevice(DEVICE_ID)).toMatchObject({ deleted: false, isServer: false });
    expect(await captureStore.findDevice(DEVICE_ID)).toEqual(DEVICE);
  });

  it('treats a denied start row as no session and any ended row as ended', async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ actionKey: CAPTURE_STARTED_KEY, outcome: 'DENIED' }])
      .mockResolvedValueOnce([{ actionKey: CAPTURE_STARTED_KEY, outcome: 'SUCCEEDED' }])
      .mockResolvedValueOnce([
        { actionKey: CAPTURE_STARTED_KEY, outcome: 'SUCCEEDED' },
        { actionKey: CAPTURE_ENDED_KEY, outcome: 'FAILED' },
      ]);
    ActiveRecordRegistry.configureForTest({ eventLog: { findMany } }, null);
    const captureStore = prismaCaptureSessionStore(ActiveRecordRegistry.client);
    expect(await captureStore.sessionRows(DEVICE_ID, SESSION_ID)).toEqual({ started: false, ended: false });
    expect(await captureStore.sessionRows(DEVICE_ID, SESSION_ID)).toEqual({ started: true, ended: false });
    expect(await captureStore.sessionRows(DEVICE_ID, SESSION_ID)).toEqual({ started: true, ended: true });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        targetId: DEVICE_ID,
        requestId: SESSION_ID,
        actionKey: { in: [CAPTURE_STARTED_KEY, CAPTURE_ENDED_KEY] },
      },
      select: { actionKey: true, outcome: true },
    });
  });
});

describe('bios capture session arguments', () => {
  it.each([
    ['an operator that is not an email', { operator: 'root' }],
    ['a device that is not a uuid', { device: 'capture-bench-01' }],
    ['a reason shorter than ten characters', { reason: 'testing' }],
    ['a capture set that is not kebab-case', { captureSet: 'Virtualization Set' }],
    ['an unknown key', { force: true }],
  ])('rejects %s', (_name, override) => {
    expect(startArgsSchema.safeParse({ ...START, ...override }).success).toBe(false);
  });

  it('rejects a start without a consent phrase', () => {
    const { consent: _consent, ...withoutConsent } = START;
    expect(startArgsSchema.safeParse(withoutConsent).success).toBe(false);
  });

  it.each([
    ['an unknown outcome', { outcome: 'fine' }],
    ['a hash that is not sha256 hex', { startSha256: 'abc' }],
    ['a missing operator', { operator: undefined }],
  ])('rejects an end with %s', (_name, override) => {
    expect(endArgsSchema.safeParse({ operator: 'operator@example.test', outcome: 'restored', ...override }).success).toBe(
      false,
    );
  });
});

describe('bios capture session file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'capture-session-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts a session into one new file that only the owner can read and reads it back', async () => {
    const path = join(dir, 'session.json');
    const { value, record } = deps();
    const result = await startCaptureSessionWithFile(START, value, () => reserveSessionFile(path));
    expect(result).toEqual({ status: 'started', record: RECORD });
    expect(record).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir)).toEqual(['session.json']);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify(RECORD, null, 2)}\n`);
    expect(readSessionFile(path)).toEqual(RECORD);
  });

  it('reserves an empty owner-only file before the start row and fills it after the row', async () => {
    const path = join(dir, 'session.json');
    const { value, record } = deps();
    const seen: string[] = [];
    record.mockImplementation(() => {
      seen.push(`${statSync(path).size}:${statSync(path).mode & 0o777}`);
      return Promise.resolve();
    });
    await startCaptureSessionWithFile(START, value, () => reserveSessionFile(path));
    expect(seen).toEqual([`0:${0o600}`]);
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  it('refuses a session file that already exists before any read or row and leaves it unchanged', async () => {
    const path = join(dir, 'session.json');
    writeFileSync(path, 'earlier session');
    const findOperator = vi.fn<CaptureSessionStore['findOperator']>().mockResolvedValue(OPERATOR);
    const { value, record } = deps({ findOperator });
    await expect(startCaptureSessionWithFile(START, value, () => reserveSessionFile(path))).rejects.toThrow(
      'every session gets a new session file',
    );
    expect(findOperator).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('earlier session');
  });

  it('refuses a session file in a missing directory before any row and creates nothing', async () => {
    const { value, record } = deps();
    await expect(
      startCaptureSessionWithFile(START, value, () => reserveSessionFile(join(dir, 'missing', 'session.json'))),
    ).rejects.toThrow('ENOENT');
    expect(record).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ['a file', (target: string) => writeFileSync(target, 'target')],
    ['nothing', () => undefined],
  ])('refuses a session file path that is a symlink to %s and does not write through it', (_name, prepare) => {
    const target = join(dir, 'target.json');
    const path = join(dir, 'session.json');
    prepare(target);
    const before = existsSync(target) ? readFileSync(target, 'utf8') : null;
    symlinkSync(target, path);
    expect(() => reserveSessionFile(path)).toThrow('every session gets a new session file');
    expect(existsSync(target) ? readFileSync(target, 'utf8') : null).toBe(before);
  });

  it.each([
    ['an operator refusal with no row', { findOperator: () => Promise.resolve(null) }, 0],
    ['a device refusal with a DENIED row', { findDevice: () => Promise.resolve(null) }, 1],
    ['a rented device', { hasActiveDeployment: () => Promise.resolve(true) }, 1],
    ['a busy device', { nonTerminalJobIds: () => Promise.resolve(['job-7']) }, 1],
  ] satisfies [string, Partial<CaptureSessionStore>, number][])(
    'leaves no reserved file after %s',
    async (_name, overrides, rows) => {
      const path = join(dir, 'session.json');
      const { value, record } = deps(overrides);
      const result = await startCaptureSessionWithFile(START, value, () => reserveSessionFile(path));
      expect(result).toMatchObject({ status: 'refused' });
      expect(record).toHaveBeenCalledTimes(rows);
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('leaves no reserved file when the start row cannot be written', async () => {
    const path = join(dir, 'session.json');
    const { value, record } = deps();
    record.mockRejectedValue(new Error('insert failed'));
    await expect(startCaptureSessionWithFile(START, value, () => reserveSessionFile(path))).rejects.toThrow(
      'insert failed',
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it('fails with the session id, the row and the record when the file cannot be written after the row', async () => {
    const path = join(dir, 'session.json');
    const { value, record } = deps();
    const reserve = (): SessionFileReservation => {
      const real = reserveSessionFile(path);
      return {
        path: real.path,
        write: () => {
          writeFileSync(path, '{"version": 1,');
          throw new Error('ENOSPC: no space left on device');
        },
        release: () => real.release(),
      };
    };
    const failure = await startCaptureSessionWithFile(START, value, reserve).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : '';
    expect(message).toContain(`session ${SESSION_ID} has its SUCCEEDED ${CAPTURE_STARTED_KEY} row`);
    expect(message).toContain(`requestId ${SESSION_ID}, device ${DEVICE_ID}`);
    expect(message).toContain(path);
    expect(message).toContain('ENOSPC');
    expect(message).toContain(JSON.stringify(RECORD));
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ outcome: 'SUCCEEDED' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('releases only the file that it created', () => {
    const path = join(dir, 'session.json');
    const reservation = reserveSessionFile(path);
    rmSync(path);
    writeFileSync(path, 'another session');
    reservation.release();
    expect(readFileSync(path, 'utf8')).toBe('another session');
  });

  it('releases a reservation whose file is already gone and after a write', () => {
    const path = join(dir, 'session.json');
    const gone = reserveSessionFile(path);
    rmSync(path);
    gone.release();
    const written = reserveSessionFile(path);
    written.write(RECORD);
    written.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a session file that is not a session record', () => {
    const path = join(dir, 'session.json');
    writeFileSync(path, JSON.stringify({ ...RECORD, sessionId: 'not-a-uuid' }));
    expect(() => readSessionFile(path)).toThrow('is not a session record');
    writeFileSync(path, JSON.stringify({ ...RECORD, extra: true }));
    expect(() => readSessionFile(path)).toThrow('is not a session record');
  });

  it.each([
    ['reserved and still empty', ''],
    ['partly written', JSON.stringify(RECORD, null, 2).slice(0, 80)],
  ])('refuses a session file that is %s as not a session record', (_name, content) => {
    const path = join(dir, 'session.json');
    reserveSessionFile(path);
    writeFileSync(path, content);
    expect(() => readSessionFile(path)).toThrow(`${path} is not a session record`);
  });

  it('refuses a missing session file with the read error', () => {
    expect(() => readSessionFile(join(dir, 'session.json'))).toThrow('ENOENT');
  });
});
