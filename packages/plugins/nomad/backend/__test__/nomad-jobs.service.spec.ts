import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NomadConfig } from '../../schemas';
import { BRIDGE_SERVICES_SAMPLE_VARIABLES } from '../jobspecs';
import { NomadJobsService, VAR_COPY_DEADLINE_MS, VAR_DELETE_DEADLINE_MS, VAR_MERGE_DEADLINE_MS } from '../nomad-jobs.service';
import { NomadClient } from '../nomad.client';
import { NomadHttpError } from '../nomad.errors';

const config: NomadConfig = {
  address: 'http://nomad.test:4646',
  token: 'test-acl-token',
  namespace: 'default',
  timeoutMs: 5_000,
  tlsSkipVerify: false,
  adminOrganizationId: '',
};

function stubJsonFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const { status, body } = handler(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

type StoredVariable = { items: Record<string, string>; modifyIndex: number };

// In-memory Nomad Variables store keyed by path, with the real check-and-set contract: ModifyIndex moves on every
// write, and a cas that does not match answers 409 with the stored variable (Items included).
function stubVariableStore(
  initial: Record<string, Record<string, string>>,
  hooks: { beforePut?: () => void } = {},
) {
  const store = new Map<string, StoredVariable>(
    Object.entries(initial).map(([path, items]) => [path, { items: { ...items }, modifyIndex: 10 }]),
  );
  const puts: Array<{ path: string; cas: string | null; items: Record<string, string> }> = [];
  const fetchMock = stubJsonFetch((url, init) => {
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname.replace('/v1/var/', ''));
    if (init?.method === 'PUT') {
      hooks.beforePut?.();
      const current = store.get(path);
      const items = (JSON.parse(init.body as string) as { Items: Record<string, string> }).Items;
      const cas = parsed.searchParams.get('cas');
      puts.push({ path, cas, items });
      if (Number(cas) !== (current?.modifyIndex ?? 0)) {
        return { status: 409, body: { Path: path, Items: current?.items ?? {}, ModifyIndex: current?.modifyIndex ?? 0 } };
      }
      const next = { items: { ...items }, modifyIndex: (current?.modifyIndex ?? 10) + 1 };
      store.set(path, next);
      return { status: 200, body: { Path: path, Items: next.items, ModifyIndex: next.modifyIndex } };
    }
    const current = store.get(path);
    if (!current) return { status: 404, body: { message: 'variable not found' } };
    return { status: 200, body: { Path: path, Items: current.items, ModifyIndex: current.modifyIndex } };
  });
  return { store, puts, fetchMock };
}

/** A fetch that never answers: it rejects only once the request's signal aborts, like a Nomad that stopped answering. */
const hangUntilAborted = (init?: RequestInit) =>
  new Promise<never>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')));
  });

describe('NomadJobsService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('validate returns status ok for a known-good jobspec + vars against mock Nomad', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'bridge-services', Name: 'bridge-services', Type: 'system' } };
      }
      if (url.includes('/v1/validate/job')) {
        return { status: 200, body: { ValidationErrors: null, Warnings: '', DriverConfigValidated: true } };
      }
      return { status: 404, body: { message: 'unexpected' } };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.validate({
      jobspecId: 'bridge-services',
      variables: { ...BRIDGE_SERVICES_SAMPLE_VARIABLES },
    });

    expect(result.status).toBe('ok');
    expect(result.jobId).toBe(BRIDGE_SERVICES_SAMPLE_VARIABLES.job_name);
    expect(result.errors).toBeUndefined();
  });

  it('validate returns status error for invalid HCL without throwing', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 400, body: 'failed to parse' };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.validate({ jobHCL: 'not valid hcl {{{' });

    expect(result.status).toBe('error');
    expect(result.errors?.[0]).toMatch(/failed|parse|HTTP/i);
  });

  it('plan returns status ok against mock Nomad', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'bridge-services', Name: 'bridge-services' } };
      }
      if (url.includes('/plan')) {
        return {
          status: 200,
          body: { JobModifyIndex: 1, Diff: { Type: 'Added' }, FailedTGAllocs: null },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.plan({
      jobspecId: 'bridge-services',
      variables: { ...BRIDGE_SERVICES_SAMPLE_VARIABLES },
    });

    expect(result.status).toBe('ok');
    expect(result.failedPlacements).toBe(false);
    expect(result.diffSummary).toBe('plan added');
    expect(result.jobId).toBe(BRIDGE_SERVICES_SAMPLE_VARIABLES.job_name);
  });

  it('shipped jobspec aligns Job.Namespace and parse Variables with request namespace', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return {
          status: 200,
          body: { ID: 'bridge-services', Name: 'bridge-services', Namespace: 'default', Type: 'system' },
        };
      }
      if (url.includes('/v1/jobs?')) {
        return {
          status: 200,
          body: { EvalID: 'eval-ns', EvalCreateIndex: 1, JobModifyIndex: 2 },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.submit({
      jobspecId: 'bridge-services',
      namespace: 'brokkr',
      variables: { ...BRIDGE_SERVICES_SAMPLE_VARIABLES },
    });

    expect(result.status).toBe('ok');
    const parseCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/v1/jobs/parse')) as
      | [string, RequestInit]
      | undefined;
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/v1/jobs?')) as
      | [string, RequestInit]
      | undefined;
    expect(parseCall?.[0]).toContain('namespace=brokkr');
    expect(JSON.parse(String(parseCall?.[1].body))).toMatchObject({
      Variables: expect.stringContaining('"namespace":"brokkr"'),
    });
    expect(submitCall?.[0]).toContain('namespace=brokkr');
    expect(JSON.parse(String(submitCall?.[1].body))).toMatchObject({
      Job: expect.objectContaining({ Namespace: 'brokkr' }),
    });
  });

  it('inline jobHCL keeps job_name in Nomad Variables and does not rename Job.ID', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'from-hcl-label', Name: 'from-hcl-label', Type: 'service' } };
      }
      if (url.includes('/v1/validate/job')) {
        return { status: 200, body: { ValidationErrors: null, DriverConfigValidated: true } };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.validate({
      jobHCL: 'variable "job_name" { type = string }\njob "from-hcl-label" { type = "service" datacenters = ["dc1"] }',
      variables: { job_name: 'should-reach-nomad' },
    });

    expect(result.status).toBe('ok');
    expect(result.jobId).toBe('from-hcl-label');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { Variables: string };
    expect(body.Variables).toContain('"job_name"');
    expect(body.Variables).toContain('should-reach-nomad');
  });

  it('plan with diff:false tolerates Nomad Diff:null', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'bridge-services' } };
      }
      if (url.includes('/plan')) {
        return { status: 200, body: { JobModifyIndex: 1, Diff: null, FailedTGAllocs: null } };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.plan({
      job: { ID: 'bridge-services' },
      diff: false,
    });

    expect(result.status).toBe('ok');
    expect(result.diffSummary).toBe('plan ok');
  });

  it('submit returns ok with jobId and evalId (create-or-update)', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'bridge-services', Name: 'bridge-services' } };
      }
      if (url.endsWith('/v1/jobs?namespace=default') || url.includes('/v1/jobs?')) {
        return {
          status: 200,
          body: { EvalID: 'eval-abc', EvalCreateIndex: 1, JobModifyIndex: 2 },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.submit({
      jobspecId: 'bridge-services',
      variables: { ...BRIDGE_SERVICES_SAMPLE_VARIABLES },
    });

    expect(result.status).toBe('ok');
    expect(result.jobId).toBe(BRIDGE_SERVICES_SAMPLE_VARIABLES.job_name);
    expect(result.evalId).toBe('eval-abc');
    expect(result.submittedAt).toMatch(/^\d{4}-/);
  });

  it('submit stores the parsed HCL and its encoded variables on the Nomad Submission', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'from-hcl-label', Name: 'from-hcl-label' } };
      }
      if (url.includes('/v1/jobs?')) {
        return { status: 200, body: { EvalID: 'eval-sub', EvalCreateIndex: 1, JobModifyIndex: 2 } };
      }
      return { status: 404, body: {} };
    });
    const jobHCL = 'variable "zone_id" { type = string }\njob "from-hcl-label" { type = "service" }';

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.submit({ jobHCL, variables: { zone_id: 'z-1', priority: 80 } });

    expect(result.status).toBe('ok');
    const parseCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/v1/jobs/parse')) as [
      string,
      RequestInit,
    ];
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/v1/jobs?')) as [string, RequestInit];
    const parseBody = JSON.parse(String(parseCall[1].body)) as { Variables: string };
    const submitBody = JSON.parse(String(submitCall[1].body)) as { Submission: Record<string, unknown> };
    expect(submitBody.Submission).toEqual({ Source: jobHCL, Format: 'hcl2', Variables: parseBody.Variables });
    expect(parseBody.Variables).toBe('{"zone_id":"z-1","priority":80}');
  });

  it('submit with a pre-parsed job forwards the caller source + variables and omits Submission without source', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/jobs?')) {
        return { status: 200, body: { EvalID: 'eval-pre', EvalCreateIndex: 1, JobModifyIndex: 2 } };
      }
      return { status: 404, body: {} };
    });
    const service = new NomadJobsService(new NomadClient(config));

    await service.submit({
      job: { ID: 'bridge-networks' },
      source: 'job "bridge-networks" {}',
      variables: { zone_id: 'z-1' },
    });
    await service.submit({ job: { ID: 'bridge-networks' }, variables: { zone_id: 'z-1' } });

    const [withSource, withoutSource] = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>,
    );
    expect(withSource?.Submission).toEqual({
      Source: 'job "bridge-networks" {}',
      Format: 'hcl2',
      Variables: '{"zone_id":"z-1"}',
    });
    expect(withoutSource).toEqual({ Job: { ID: 'bridge-networks' } });
  });

  it('submit returns status error on Nomad rejection', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/v1/jobs/parse')) {
        return { status: 200, body: { ID: 'bridge-services-example' } };
      }
      if (url.includes('/v1/jobs')) {
        return { status: 500, body: 'permission denied' };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.submit({ job: { ID: 'bridge-services-example' } });

    expect(result.status).toBe('error');
    expect(result.evalId).toBeNull();
    expect(result.error).toMatch(/permission denied|HTTP 500/i);
  });

  it('status returns structured not-ok when job is missing (not 500)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        text: async () => 'not found',
      }),
    );

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.status({ jobId: 'missing-job', oneShot: false });

    expect(result.ok).toBe(false);
    expect(result.done).toBe(true);
    expect(result.stage).toBe('failed');
    expect(result.failures[0]).toMatch(/not found/i);
    expect(NomadHttpError).toBeTruthy();
  });

  it('status reports running when allocs are healthy', async () => {
    stubJsonFetch((url) => {
      if (url.includes('/allocations')) {
        return {
          status: 200,
          body: [
            {
              ID: 'alloc-1',
              JobID: 'job-1',
              ClientStatus: 'running',
              TaskGroup: 'api',
              JobVersion: 1,
              TaskStates: { app: { State: 'running', Failed: false } },
            },
          ],
        };
      }
      if (url.includes('/v1/job/')) {
        return {
          status: 200,
          body: {
            Status: 'running',
            Version: 1,
            TaskGroups: [{ Name: 'api', Tasks: [{ Name: 'app' }] }],
          },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.status({ jobId: 'job-1', elapsedMs: 1000, oneShot: false });

    expect(result.stage).toBe('running');
    expect(result.done).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('dispatch returns dispatchedJobId + evalId and forwards namespace like stop', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/job/facts/dispatch')) {
        return {
          status: 200,
          body: { DispatchedJobID: 'facts/dispatch-1722890000-abcdef', EvalID: 'eval-d1' },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.dispatch({
      jobId: 'facts',
      meta: { zone_id: 'z-9' },
      payload: 'collect these facts',
      namespace: 'brokkr',
    });

    expect(result).toEqual({
      status: 'ok',
      error: null,
      dispatchedJobId: 'facts/dispatch-1722890000-abcdef',
      evalId: 'eval-d1',
      jobId: 'facts',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/job/facts/dispatch?namespace=brokkr');
    const body = JSON.parse(String(init.body)) as { Payload: string };
    expect(body.Payload).toBe(Buffer.from('collect these facts', 'utf8').toString('base64'));
  });

  it('dispatch returns status error on Nomad rejection', async () => {
    stubJsonFetch(() => ({ status: 500, body: 'job is not parameterized' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.dispatch({ jobId: 'not-parameterized' });

    expect(result.status).toBe('error');
    expect(result.dispatchedJobId).toBeNull();
    expect(result.evalId).toBeNull();
    expect(result.jobId).toBe('not-parameterized');
    expect(result.error).toMatch(/not parameterized|HTTP 500/i);
  });

  it('allocs maps alloc stubs (node, task states, timestamps) for a dispatched child job', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/allocations')) {
        return {
          status: 200,
          body: [
            {
              ID: 'alloc-1',
              JobID: 'facts/dispatch-1722890000-abcdef',
              Name: 'facts/dispatch-1722890000-abcdef.collect[0]',
              NodeID: 'node-1',
              NodeName: 'client-a',
              ClientStatus: 'complete',
              TaskGroup: 'collect',
              CreateTime: 1_722_890_000_000_000_000,
              ModifyTime: 1_722_890_060_000_000_000,
              TaskStates: {
                collect: { State: 'dead', Failed: false, FinishedAt: '2026-08-04T20:01:00Z' },
              },
            },
          ],
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.allocs({ jobId: 'facts/dispatch-1722890000-abcdef' });

    expect(result.status).toBe('ok');
    expect(result.jobId).toBe('facts/dispatch-1722890000-abcdef');
    expect(result.allocs).toHaveLength(1);
    expect(result.allocs[0]).toMatchObject({
      id: 'alloc-1',
      nodeId: 'node-1',
      nodeName: 'client-a',
      clientStatus: 'complete',
      taskGroup: 'collect',
      createTime: 1_722_890_000_000_000_000,
      modifyTime: 1_722_890_060_000_000_000,
    });
    expect(result.allocs[0]?.tasks).toEqual([
      { task: 'collect', state: 'dead', failed: false, finishedAt: '2026-08-04T20:01:00Z' },
    ]);
    expect(String((fetchMock.mock.calls[0] as [string])[0])).toContain('facts%2Fdispatch-1722890000-abcdef');
  });

  it('allocs returns status error with empty allocs on Nomad failure', async () => {
    stubJsonFetch(() => ({ status: 500, body: 'rpc error' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.allocs({ jobId: 'job-1' });

    expect(result.status).toBe('error');
    expect(result.allocs).toEqual([]);
    expect(result.jobId).toBe('job-1');
    expect(result.error).toMatch(/rpc error|HTTP 500/i);
  });

  it('readJob maps task groups to camelCase config/resources/env', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/job/zone-bridge')) {
        return {
          status: 200,
          body: {
            ID: 'zone-bridge',
            Name: 'zone-bridge',
            Status: 'running',
            TaskGroups: [
              {
                Name: 'api',
                Tasks: [
                  {
                    Name: 'app',
                    Config: { image: 'registry.example/app:1', args: ['--serve'] },
                    Resources: { CPU: 500, MemoryMB: 256 },
                    Env: { PORT: '80', HOST: '0.0.0.0' },
                  },
                ],
              },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.readJob({ jobId: 'zone-bridge' });

    expect(result).toEqual({
      status: 'ok',
      error: null,
      jobId: 'zone-bridge',
      name: 'zone-bridge',
      jobStatus: 'running',
      taskGroups: [
        {
          name: 'api',
          tasks: [
            {
              task: 'app',
              config: { image: 'registry.example/app:1', args: ['--serve'] },
              resources: { cpu: 500, memoryMB: 256 },
              env: { PORT: '80', HOST: '0.0.0.0' },
            },
          ],
        },
      ],
    });
    expect(String((fetchMock.mock.calls[0] as [string])[0])).toContain('/v1/job/zone-bridge');
  });

  it('readJob tolerates null Config/Resources/Env and missing TaskGroups fields', async () => {
    stubJsonFetch(() => ({
      status: 200,
      body: {
        ID: 'sparse-job',
        Name: null,
        Status: null,
        TaskGroups: [
          { Name: 'g', Tasks: [{ Name: 't', Config: null, Resources: null, Env: null }] },
          { Name: 'empty' },
        ],
      },
    }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.readJob({ jobId: 'sparse-job' });

    expect(result.status).toBe('ok');
    expect(result.name).toBeNull();
    expect(result.jobStatus).toBeNull();
    expect(result.taskGroups).toEqual([
      { name: 'g', tasks: [{ task: 't', config: null, resources: { cpu: null, memoryMB: null }, env: null }] },
      { name: 'empty', tasks: [] },
    ]);
  });

  it('readJob returns status error with empty taskGroups on Nomad failure', async () => {
    stubJsonFetch(() => ({ status: 404, body: 'job not found' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.readJob({ jobId: 'missing-job' });

    expect(result.status).toBe('error');
    expect(result.jobId).toBe('missing-job');
    expect(result.name).toBeNull();
    expect(result.jobStatus).toBeNull();
    expect(result.taskGroups).toEqual([]);
    expect(result.error).toMatch(/not found|HTTP 404/i);
    expect(result.notFound).toBe(true);
  });

  it('readJob does not flag notFound for a non-404 Nomad failure', async () => {
    stubJsonFetch(() => ({ status: 403, body: 'ACL token not found' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.readJob({ jobId: 'any-job' });

    expect(result.status).toBe('error');
    expect(result.notFound).toBe(false);
  });

  it('logs returns raw text with echoed read parameters', async () => {
    const rawLog = 'collector started\ncollector finished\n';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => rawLog });
    vi.stubGlobal('fetch', fetchMock);

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.logs({
      allocId: 'alloc-1',
      task: 'collect',
      type: 'stderr',
      origin: 'end',
      offset: 2048,
    });

    expect(result).toEqual({
      status: 'ok',
      error: null,
      text: rawLog,
      allocId: 'alloc-1',
      task: 'collect',
      type: 'stderr',
      origin: 'end',
      offset: 2048,
    });
    expect(String((fetchMock.mock.calls[0] as [string])[0])).toContain('/v1/client/fs/logs/alloc-1');
  });

  it('logs returns status error with null text on Nomad failure', async () => {
    stubJsonFetch(() => ({ status: 404, body: 'unknown allocation' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.logs({
      allocId: 'missing',
      task: 'collect',
      type: 'stdout',
      origin: 'end',
      offset: 16_384,
    });

    expect(result.status).toBe('error');
    expect(result.text).toBeNull();
    expect(result.error).toMatch(/unknown allocation|HTTP 404/i);
  });

  it('nodes lists node stubs with null meta (list stubs omit Meta)', async () => {
    stubJsonFetch((url) => {
      if (url.endsWith('/v1/nodes')) {
        return {
          status: 200,
          body: [
            {
              ID: 'node-1',
              Name: 'client-a',
              Status: 'ready',
              SchedulingEligibility: 'eligible',
              Datacenter: 'dc1',
              NodePool: 'default',
              Address: '10.0.0.5',
              Version: '1.8.0',
              Drivers: { docker: { Detected: true, Healthy: true }, exec: { Detected: false } },
            },
          ],
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.nodes({});

    expect(result.status).toBe('ok');
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      id: 'node-1',
      name: 'client-a',
      status: 'ready',
      schedulingEligibility: 'eligible',
      datacenter: 'dc1',
      nodePool: 'default',
      address: '10.0.0.5',
      version: '1.8.0',
      meta: null,
    });
    expect(result.nodes[0]?.drivers).toEqual({
      docker: { detected: true, healthy: true },
      exec: { detected: false, healthy: null },
    });
  });

  it('nodes with nodeId reads the detail endpoint and returns meta + attribute version', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/node/node-1')) {
        return {
          status: 200,
          body: {
            ID: 'node-1',
            Name: 'client-a',
            Status: 'ready',
            SchedulingEligibility: 'eligible',
            Datacenter: 'dc1',
            NodePool: 'default',
            HTTPAddr: '10.0.0.5:4646',
            Attributes: { 'nomad.version': '1.8.0' },
            Meta: { rack: 'r1', zone: 'z-9' },
            Drivers: { docker: { Detected: true, Healthy: true } },
          },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.nodes({ nodeId: 'node-1' });

    expect(result.status).toBe('ok');
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.meta).toEqual({ rack: 'r1', zone: 'z-9' });
    expect(result.nodes[0]?.version).toBe('1.8.0');
    expect(result.nodes[0]?.address).toBe('10.0.0.5:4646');
    expect((fetchMock.mock.calls[0] as [string])[0]).toContain('/v1/node/node-1');
  });

  it('nodes returns status error with empty nodes on Nomad failure', async () => {
    stubJsonFetch(() => ({ status: 403, body: 'Permission denied' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.nodes({});

    expect(result.status).toBe('error');
    expect(result.nodes).toEqual([]);
    expect(result.error).toMatch(/permission denied|HTTP 403/i);
  });

  it('stop returns status ok and forwards purge=false by default', async () => {
    const fetchMock = stubJsonFetch((url) => {
      if (url.includes('/v1/job/job-1') && url.includes('purge=false')) {
        return {
          status: 200,
          body: { EvalID: 'eval-stop', EvalCreateIndex: 1, JobModifyIndex: 2 },
        };
      }
      return { status: 404, body: {} };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.stop({ jobId: 'job-1' });

    expect(result.status).toBe('ok');
    expect(result.evalId).toBe('eval-stop');
    expect(result.jobId).toBe('job-1');
    expect(result.purge).toBe(false);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('purge=false');
    expect(init.method).toBe('DELETE');
  });

  it('varUpsert writes a missing variable and verifies it by read-back', async () => {
    let written = false;
    const fetchMock = stubJsonFetch((url, init) => {
      if (!url.includes('/v1/var/brokkr-bridge/env')) return { status: 500, body: 'unexpected url' };
      if (init?.method === 'PUT') {
        written = true;
        return { status: 200, body: { Path: 'brokkr-bridge/env', Items: { HH_ENV: 'lab' }, ModifyIndex: 1 } };
      }
      if (!written) return { status: 404, body: { message: 'variable not found' } };
      return { status: 200, body: { Path: 'brokkr-bridge/env', Items: { HH_ENV: 'lab' }, ModifyIndex: 1 } };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varUpsert({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

    expect(result).toEqual({ status: 'written', path: 'brokkr-bridge/env', error: null });
    // read (404) -> write -> verification read.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('varUpsert reports unchanged without writing when stored Items already match', async () => {
    const fetchMock = stubJsonFetch(() => ({
      status: 200,
      body: { Path: 'brokkr-bridge/env', Items: { HH_ENV: 'lab' }, ModifyIndex: 4 },
    }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varUpsert({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

    expect(result.status).toBe('unchanged');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1]?.method).toBe('GET');
  });

  it('varUpsert with createOnly keeps a stored variable whose Items differ, so a generated secret is not rotated', async () => {
    const fetchMock = stubJsonFetch(() => ({
      status: 200,
      body: { Path: 'nomad/jobs/bridge', Items: { TOKEN: 'stored' }, ModifyIndex: 4 },
    }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varUpsert({ path: 'nomad/jobs/bridge', items: { TOKEN: 'fresh' }, createOnly: true });

    expect(result.status).toBe('unchanged');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1]?.method).toBe('GET');
  });

  it('varUpsert rewrites when Items differ and treats differing key sets as a change', async () => {
    const stored: Record<string, string> = { HH_ENV: 'lab', EXTRA: 'stale' };
    const fetchMock = stubJsonFetch((url, init) => {
      if (init?.method === 'PUT') {
        delete stored.EXTRA;
        return { status: 200, body: { Path: 'brokkr-bridge/env', Items: { ...stored }, ModifyIndex: 5 } };
      }
      return { status: 200, body: { Path: 'brokkr-bridge/env', Items: { ...stored }, ModifyIndex: 5 } };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varUpsert({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

    expect(result.status).toBe('written');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('varUpsert reports a value-free error when the read-back does not match the write', async () => {
    stubJsonFetch((url, init) => {
      if (init?.method === 'PUT') {
        return { status: 200, body: { Path: 'brokkr-bridge/env', Items: { HH_ENV: 'other' }, ModifyIndex: 6 } };
      }
      return { status: 200, body: { Path: 'brokkr-bridge/env', Items: { HH_ENV: 'other' }, ModifyIndex: 6 } };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varUpsert({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

    expect(result.status).toBe('error');
    expect(result.error).toBe('post-write verification failed: read-back differs from the write');
    expect(result.error).not.toContain('lab');
    expect(result.error).not.toContain('other');
  });

  it('varUpsert returns status error on Nomad rejection instead of throwing', async () => {
    stubJsonFetch(() => ({ status: 403, body: 'Permission denied' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varUpsert({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

    expect(result.status).toBe('error');
    expect(result.error).toMatch(/permission denied|HTTP 403/i);
  });

  it('varExists lists metadata per path and splits exact matches from missing ones', async () => {
    const stored = ['brokkr-bridge/env', 'brokkr-bridge/env-archive', 'brokkr-bridge/gitlab-tokens/read-deploy'];
    const fetchMock = stubJsonFetch((url, init) => {
      if (init?.method !== 'GET' || !url.includes('/v1/vars?')) return { status: 500, body: 'unexpected call' };
      const prefix = new URL(url).searchParams.get('prefix') ?? '';
      return {
        status: 200,
        body: stored.filter((path) => path.startsWith(prefix)).map((path) => ({ Path: path, ModifyIndex: 1 })),
      };
    });

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varExists({
      paths: ['brokkr-bridge/env', 'brokkr-bridge/gitlab-tokens/write-deploy', 'brokkr-bridge/env'],
      namespace: 'brokkr-bridge',
    });

    expect(result).toEqual({
      status: 'ok',
      present: ['brokkr-bridge/env'],
      missing: ['brokkr-bridge/gitlab-tokens/write-deploy'],
      error: null,
    });
    // Duplicates collapse to one list call; no /v1/var/:path read (Items) is ever issued.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls as [string][]) {
      expect(call[0]).toContain('/v1/vars?prefix=');
      expect(call[0]).toContain('namespace=brokkr-bridge');
    }
  });

  it('varExists does not treat a longer sibling path as the requested one', async () => {
    stubJsonFetch(() => ({ status: 200, body: [{ Path: 'brokkr-bridge/env-archive', ModifyIndex: 1 }] }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varExists({ paths: ['brokkr-bridge/env'] });

    expect(result.present).toEqual([]);
    expect(result.missing).toEqual(['brokkr-bridge/env']);
  });

  it('varExists returns a value-free status error on Nomad rejection instead of throwing', async () => {
    stubJsonFetch(() => ({ status: 403, body: 'Permission denied' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.varExists({ paths: ['brokkr-bridge/env'] });

    expect(result.status).toBe('error');
    expect(result.present).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.error).toMatch(/permission denied|HTTP 403/i);
  });

  describe('varMerge', () => {
    it('creates an absent variable with cas=0 and names the changed keys', async () => {
      const { store, puts } = stubVariableStore({});
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

      expect(result).toEqual({
        status: 'written',
        path: 'brokkr-bridge/env',
        error: null,
        changedKeys: ['HH_ENV'],
        driftedKeys: [],
      });
      expect(puts).toEqual([{ path: 'brokkr-bridge/env', cas: '0', items: { HH_ENV: 'lab' } }]);
      expect(store.get('brokkr-bridge/env')?.items).toEqual({ HH_ENV: 'lab' });
    });

    it('keeps the keys another writer stored (the whole-variable put drops them)', async () => {
      const { store, puts } = stubVariableStore({ 'brokkr-bridge/env': { HF_TOKEN: 'hf-secret', HH_ENV: 'old' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

      expect(result.status).toBe('written');
      expect(result.changedKeys).toEqual(['HH_ENV']);
      expect(store.get('brokkr-bridge/env')?.items).toEqual({ HF_TOKEN: 'hf-secret', HH_ENV: 'lab' });
      expect(puts[0]?.cas).toBe('10');
    });

    it('does not write when the requested keys already hold these values', async () => {
      const { puts, fetchMock } = stubVariableStore({ 'brokkr-bridge/env': { HH_ENV: 'lab', OTHER: 'x' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'brokkr-bridge/env', items: { HH_ENV: 'lab' } });

      expect(result).toEqual({
        status: 'unchanged',
        path: 'brokkr-bridge/env',
        error: null,
        changedKeys: [],
        driftedKeys: [],
      });
      expect(puts).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('re-reads and retries on a check-and-set conflict, so a concurrent writer key survives', async () => {
      let raced = false;
      const stub = stubVariableStore(
        { p: { A: '1' } },
        {
          beforePut: () => {
            if (raced) return;
            raced = true;
            // another writer lands between our read and our write
            stub.store.set('p', { items: { A: '1', B: 'theirs' }, modifyIndex: 11 });
          },
        },
      );
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'p', items: { C: '3' } });

      expect(result.status).toBe('written');
      expect(stub.store.get('p')?.items).toEqual({ A: '1', B: 'theirs', C: '3' });
      expect(stub.puts.map((put) => put.cas)).toEqual(['10', '11']);
    });

    it('gives up with a value-free error when the conflict persists', async () => {
      const stub = stubVariableStore(
        { p: { A: 'secret-a' } },
        {
          beforePut: () => {
            stub.store.get('p')!.modifyIndex += 1;
          },
        },
      );
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'p', items: { C: 'secret-c' } });

      expect(result.status).toBe('error');
      expect(result.error).toContain('check-and-set conflict persisted after 5 attempts');
      expect(JSON.stringify(result)).not.toMatch(/secret-a|secret-c/);
      expect(stub.puts).toHaveLength(5);
    });

    it('starts no new attempt past the deadline', async () => {
      vi.useFakeTimers();
      try {
        const stub = stubVariableStore(
          { p: { A: '1' } },
          {
            beforePut: () => {
              stub.store.get('p')!.modifyIndex += 1;
              vi.setSystemTime(Date.now() + VAR_MERGE_DEADLINE_MS + 1);
            },
          },
        );
        const service = new NomadJobsService(new NomadClient(config));

        const result = await service.varMerge({ path: 'p', items: { C: '3' } });

        expect(result.status).toBe('error');
        expect(result.error).toContain(`merge deadline of ${VAR_MERGE_DEADLINE_MS}ms`);
        expect(stub.puts).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keepExisting sets only absent keys and never rotates a stored one', async () => {
      const { store, puts } = stubVariableStore({ p: { TOKEN: 'stored', OTHER: 'x' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({
        path: 'p',
        items: { TOKEN: 'fresh', ADDED: 'new' },
        keepExisting: true,
      });

      expect(result.status).toBe('written');
      expect(result.changedKeys).toEqual(['ADDED']);
      expect(store.get('p')?.items).toEqual({ TOKEN: 'stored', OTHER: 'x', ADDED: 'new' });
      expect(puts).toHaveLength(1);
    });

    it('keepExisting reports unchanged without writing when every requested key is stored', async () => {
      const { puts } = stubVariableStore({ p: { TOKEN: 'stored' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'p', items: { TOKEN: 'fresh' }, keepExisting: true });

      expect(result.status).toBe('unchanged');
      expect(puts).toEqual([]);
    });

    it('keepExisting treats a key named like an Object.prototype member as absent, not as stored', async () => {
      const { store } = stubVariableStore({ p: { OTHER: 'x' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({
        path: 'p',
        items: { toString: 'a', constructor: 'b', hasOwnProperty: 'c' },
        keepExisting: true,
      });

      expect(result).toMatchObject({ status: 'written', driftedKeys: [] });
      expect([...result.changedKeys].sort()).toEqual(['constructor', 'hasOwnProperty', 'toString']);
      expect(store.get('p')?.items).toEqual({ OTHER: 'x', toString: 'a', constructor: 'b', hasOwnProperty: 'c' });
    });

    it('keepExisting names a stored key whose value differs, never its value, and writes nothing for it', async () => {
      const { store, puts } = stubVariableStore({ p: { TOKEN: 'stored-secret', SAME: 'equal' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({
        path: 'p',
        items: { TOKEN: 'hub-secret', SAME: 'equal' },
        keepExisting: true,
      });

      expect(result).toEqual({ status: 'unchanged', path: 'p', error: null, changedKeys: [], driftedKeys: ['TOKEN'] });
      expect(JSON.stringify(result)).not.toMatch(/stored-secret|hub-secret/);
      expect(store.get('p')?.items).toEqual({ TOKEN: 'stored-secret', SAME: 'equal' });
      expect(puts).toEqual([]);
    });

    it('keepExisting still reports drift when it writes an absent key in the same call', async () => {
      const { store } = stubVariableStore({ p: { TOKEN: 'stored-secret' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({
        path: 'p',
        items: { TOKEN: 'hub-secret', ADDED: 'new' },
        keepExisting: true,
      });

      expect(result).toMatchObject({ status: 'written', changedKeys: ['ADDED'], driftedKeys: ['TOKEN'] });
      expect(store.get('p')?.items).toEqual({ TOKEN: 'stored-secret', ADDED: 'new' });
    });

    it('without keepExisting a differing key is overwritten and nothing is reported as drift', async () => {
      const { store } = stubVariableStore({ p: { TOKEN: 'stored-secret' } });
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'p', items: { TOKEN: 'hub-secret' } });

      expect(result).toMatchObject({ status: 'written', changedKeys: ['TOKEN'], driftedKeys: [] });
      expect(store.get('p')?.items).toEqual({ TOKEN: 'hub-secret' });
    });

    describe('deadline reaches the requests themselves', () => {
      const START = 1_000_000;
      const DEADLINE = START + VAR_MERGE_DEADLINE_MS;
      let clock = START;

      /** Fetch whose handler can hang until the request's signal aborts, like a Nomad that stopped answering. */
      function stubFetch(handler: (url: string, init: RequestInit) => Promise<{ status: number; body: unknown }>) {
        const fetchMock = vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
          const { status, body } = await handler(url, init);
          return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
        });
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
      }

      beforeEach(() => {
        clock = START;
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
      });

      it('aborts a read that is still in flight when the deadline passes, and writes nothing', async () => {
        // the first clock read fixes the deadline; every later one finds 30 ms of it left
        let reads = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => (reads++ === 0 ? START : DEADLINE - 30));
        const fetchMock = stubFetch(async (_url, init) => hangUntilAborted(init));
        const service = new NomadJobsService(new NomadClient({ ...config, timeoutMs: 60_000 }));

        const result = await service.varMerge({ path: 'p', items: { A: '1' } });

        expect(result.status).toBe('error');
        expect(result.error).toContain(`merge deadline of ${VAR_MERGE_DEADLINE_MS}ms`);
        expect(result.error).toContain('while reading');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      it('does not start the write when the read used up the deadline', async () => {
        const fetchMock = stubFetch(async () => {
          clock = DEADLINE + 1;
          return { status: 200, body: { Path: 'p', Items: { B: '2' }, ModifyIndex: 10 } };
        });
        const service = new NomadJobsService(new NomadClient(config));

        const result = await service.varMerge({ path: 'p', items: { A: '1' } });

        expect(result.status).toBe('error');
        expect(result.error).toContain('before the write was started; nothing was written');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      it('aborts a write that is still in flight at the deadline and says it may have been applied', async () => {
        const fetchMock = stubFetch(async (_url, init) => {
          if (init.method === 'PUT') return hangUntilAborted(init);
          // the read answers with 30 ms of the deadline left, so the write has 30 ms
          clock = DEADLINE - 30;
          return { status: 200, body: { Path: 'p', Items: { B: '2' }, ModifyIndex: 10 } };
        });
        const service = new NomadJobsService(new NomadClient({ ...config, timeoutMs: 60_000 }));

        const result = await service.varMerge({ path: 'p', items: { A: '1' } });

        expect(result.status).toBe('error');
        expect(result.error).toContain('write was in flight');
        expect(result.error).toContain('may or may not have been applied');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(result)).not.toMatch(/"1"|"2"/);
      });
    });

    it('refuses to write when Nomad returns no ModifyIndex for an existing variable', async () => {
      const fetchMock = stubJsonFetch(() => ({ status: 200, body: { Path: 'p', Items: { A: '1' } } }));
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'p', items: { B: '2' } });

      expect(result.status).toBe('error');
      expect(result.error).toContain('no ModifyIndex');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('returns a value-free error on Nomad rejection instead of throwing', async () => {
      stubJsonFetch(() => ({ status: 403, body: 'Permission denied' }));
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varMerge({ path: 'p', items: { A: 'secret-a' } });

      expect(result.status).toBe('error');
      expect(result.error).toMatch(/permission denied|HTTP 403/i);
      expect(JSON.stringify(result)).not.toContain('secret-a');
    });
  });

  it('stop returns status error on Nomad rejection', async () => {
    stubJsonFetch(() => ({ status: 500, body: 'permission denied' }));

    const service = new NomadJobsService(new NomadClient(config));
    const result = await service.stop({ jobId: 'job-1', purge: true });

    expect(result.status).toBe('error');
    expect(result.evalId).toBeNull();
    expect(result.jobId).toBe('job-1');
    expect(result.purge).toBe(true);
    expect(result.error).toMatch(/permission denied|HTTP 500/i);
    expect(result.notFound).toBe(false);
  });

  it('stop flags notFound only when Nomad answers 404', async () => {
    stubJsonFetch(() => ({ status: 404, body: 'job not found' }));
    const missing = await new NomadJobsService(new NomadClient(config)).stop({ jobId: 'job-1' });
    expect(missing.status).toBe('error');
    expect(missing.notFound).toBe(true);

    vi.unstubAllGlobals();
    stubJsonFetch(() => ({ status: 403, body: 'ACL token not found' }));
    const denied = await new NomadJobsService(new NomadClient(config)).stop({ jobId: 'job-1' });
    expect(denied.error).toMatch(/ACL token not found/);
    expect(denied.notFound).toBe(false);
  });
});

describe('NomadJobsService.varDelete', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubStore(exists: boolean) {
    const calls: Array<{ method: string; url: string }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url });
      if (method === 'DELETE') return { ok: true, status: 200, text: async () => '' };
      if (!exists) return { ok: false, status: 404, text: async () => '{"message":"variable not found"}' };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ Path: 'p', Items: { SECRET: 'stored-secret' }, ModifyIndex: 4 }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    return { calls };
  }

  it('deletes an existing Variable and never returns its value', async () => {
    const { calls } = stubStore(true);
    const service = new NomadJobsService(new NomadClient(config));

    const result = await service.varDelete({ path: 'nomad/jobs/j/api/bridge-api' });

    expect(result).toEqual({ status: 'deleted', path: 'nomad/jobs/j/api/bridge-api', error: null });
    expect(JSON.stringify(result)).not.toContain('stored-secret');
    expect(calls.map((call) => call.method)).toEqual(['GET', 'DELETE']);
  });

  it('reports absent, and sends no DELETE, when the Variable does not exist', async () => {
    const { calls } = stubStore(false);
    const service = new NomadJobsService(new NomadClient(config));

    const result = await service.varDelete({ path: 'nomad/jobs/j/api/bridge-api' });

    expect(result).toEqual({ status: 'absent', path: 'nomad/jobs/j/api/bridge-api', error: null });
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  describe('deadline reaches the requests themselves', () => {
    // The client's own timeout is 60 s in these tests, so only the deadline signal can end a hung request.
    const shortenDeadlineSignal = () =>
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), Math.min(ms, 30));
        return controller.signal;
      });

    it('aborts a read that hangs, deletes nothing, and the signal carries the deadline', async () => {
      const timeout = shortenDeadlineSignal();
      const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => hangUntilAborted(init));
      vi.stubGlobal('fetch', fetchMock);
      const service = new NomadJobsService(new NomadClient({ ...config, timeoutMs: 60_000 }));

      const result = await service.varDelete({ path: 'p' });

      expect(result.status).toBe('error');
      expect(result.error).toContain(`delete deadline of ${VAR_DELETE_DEADLINE_MS}ms`);
      expect(result.error).toContain('while reading');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(timeout.mock.calls[0]?.[0]).toBeLessThanOrEqual(VAR_DELETE_DEADLINE_MS);
    });

    it('aborts a delete that hangs and says the Variable may have been deleted', async () => {
      const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') return hangUntilAborted(init);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ Path: 'p', Items: { SECRET: 'stored-secret' }, ModifyIndex: 4 }),
        };
      });
      vi.stubGlobal('fetch', fetchMock);
      const service = new NomadJobsService(new NomadClient({ ...config, timeoutMs: 60_000 }));
      shortenDeadlineSignal();

      const result = await service.varDelete({ path: 'p' });

      expect(result.status).toBe('error');
      expect(result.error).toContain('delete was in flight');
      expect(result.error).toContain('may or may not have been deleted');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(result)).not.toContain('stored-secret');
    });

    it('gives the delete only the time the read left, not a fresh full budget', async () => {
      const START = 3_000_000;
      const READ_MS = 5_000;
      let clock = START;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const timeout = shortenDeadlineSignal();
      const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') return hangUntilAborted(init);
        clock += READ_MS;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ Path: 'p', Items: { SECRET: 'stored-secret' }, ModifyIndex: 4 }),
        };
      });
      vi.stubGlobal('fetch', fetchMock);
      const CLIENT_TIMEOUT_MS = 60_000;
      const service = new NomadJobsService(new NomadClient({ ...config, timeoutMs: CLIENT_TIMEOUT_MS }));

      const result = await service.varDelete({ path: 'p' });

      expect(result.error).toContain('delete was in flight');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // The client also makes its own per-request timeout; the deadline ones are the other calls: read, then delete.
      const deadlineMs = timeout.mock.calls.map(([ms]) => ms).filter((ms) => ms !== CLIENT_TIMEOUT_MS);
      expect(deadlineMs).toEqual([VAR_DELETE_DEADLINE_MS, VAR_DELETE_DEADLINE_MS - READ_MS]);
      expect(deadlineMs[1]).toBeLessThan(VAR_DELETE_DEADLINE_MS);
    });

    it('does not start the delete when the read used up the deadline', async () => {
      const START = 2_000_000;
      let clock = START;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const fetchMock = vi.fn().mockImplementation(async () => {
        clock = START + VAR_DELETE_DEADLINE_MS + 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ Path: 'p', Items: {}, ModifyIndex: 4 }) };
      });
      vi.stubGlobal('fetch', fetchMock);
      const service = new NomadJobsService(new NomadClient(config));

      const result = await service.varDelete({ path: 'p' });

      expect(result.status).toBe('error');
      expect(result.error).toContain('before the delete was started; nothing was deleted');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('reports an error result, not a throw, when Nomad refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => ({ ok: false, status: 403, text: async () => '{"message":"denied"}' })),
    );
    const service = new NomadJobsService(new NomadClient(config));

    const result = await service.varDelete({ path: 'p' });

    expect(result.status).toBe('error');
    expect(result.error).toContain('/v1/var/p');
  });
});

describe('NomadJobsService.varCopy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const copy = (service: NomadJobsService, extra: { keepExisting?: boolean } = {}) =>
    service.varCopy({ from: 'nomad/jobs/old', to: 'nomad/jobs/new', ...extra });

  it('creates an absent destination with cas=0 and names the copied keys', async () => {
    const { store, puts } = stubVariableStore({ 'nomad/jobs/old': { TOKEN: 'secret-token', OTHER: 'secret-other' } });
    const result = await copy(new NomadJobsService(new NomadClient(config)));

    expect(result).toEqual({
      status: 'copied',
      from: 'nomad/jobs/old',
      to: 'nomad/jobs/new',
      error: null,
      copiedKeys: ['TOKEN', 'OTHER'],
    });
    expect(puts).toEqual([
      { path: 'nomad/jobs/new', cas: '0', items: { TOKEN: 'secret-token', OTHER: 'secret-other' } },
    ]);
    expect(store.get('nomad/jobs/new')?.items).toEqual({ TOKEN: 'secret-token', OTHER: 'secret-other' });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('answers absent and writes nothing when the source does not exist', async () => {
    const { puts } = stubVariableStore({});
    const result = await copy(new NomadJobsService(new NomadClient(config)));

    expect(result).toEqual({ status: 'absent', from: 'nomad/jobs/old', to: 'nomad/jobs/new', error: null, copiedKeys: [] });
    expect(puts).toEqual([]);
  });

  it('keeps a key already stored at the destination and reports it as unchanged', async () => {
    const { store, puts } = stubVariableStore({
      'nomad/jobs/old': { TOKEN: 'old-token' },
      'nomad/jobs/new': { TOKEN: 'new-token' },
    });
    const result = await copy(new NomadJobsService(new NomadClient(config)));

    expect(result.status).toBe('unchanged');
    expect(result.copiedKeys).toEqual([]);
    expect(puts).toEqual([]);
    expect(store.get('nomad/jobs/new')?.items).toEqual({ TOKEN: 'new-token' });
    expect(JSON.stringify(result)).not.toContain('token');
  });

  it('adds only the absent keys and leaves the destination keys it already holds', async () => {
    const { store } = stubVariableStore({
      'nomad/jobs/old': { TOKEN: 'old-token', EXTRA: 'extra' },
      'nomad/jobs/new': { TOKEN: 'new-token' },
    });
    const result = await copy(new NomadJobsService(new NomadClient(config)));

    expect(result.status).toBe('copied');
    expect(result.copiedKeys).toEqual(['EXTRA']);
    expect(store.get('nomad/jobs/new')?.items).toEqual({ TOKEN: 'new-token', EXTRA: 'extra' });
  });

  it('overwrites a differing destination key when keepExisting is false', async () => {
    const { store } = stubVariableStore({
      'nomad/jobs/old': { TOKEN: 'old-token' },
      'nomad/jobs/new': { TOKEN: 'new-token' },
    });
    const result = await copy(new NomadJobsService(new NomadClient(config)), { keepExisting: false });

    expect(result.status).toBe('copied');
    expect(store.get('nomad/jobs/new')?.items).toEqual({ TOKEN: 'old-token' });
  });

  it('retries after a check-and-set conflict and keeps the key the other writer stored', async () => {
    let raced = false;
    const { store } = stubVariableStore(
      { 'nomad/jobs/old': { TOKEN: 'old-token' }, 'nomad/jobs/new': { OTHER: '1' } },
      {
        beforePut: () => {
          if (raced) return;
          raced = true;
          store.set('nomad/jobs/new', { items: { OTHER: '1', RACED: 'r' }, modifyIndex: 11 });
        },
      },
    );
    const result = await copy(new NomadJobsService(new NomadClient(config)));

    expect(result.status).toBe('copied');
    expect(store.get('nomad/jobs/new')?.items).toEqual({ OTHER: '1', RACED: 'r', TOKEN: 'old-token' });
  });

  it('refuses a copy onto itself without a Nomad call', async () => {
    const fetchMock = stubJsonFetch(() => ({ status: 200, body: {} }));
    const result = await new NomadJobsService(new NomadClient(config)).varCopy({ from: 'a/b', to: 'a/b' });

    expect(result.status).toBe('error');
    expect(result.error).toContain('different');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a value-free error on a Nomad rejection', async () => {
    stubJsonFetch(() => ({ status: 403, body: 'Permission denied' }));
    const result = await copy(new NomadJobsService(new NomadClient(config)));

    expect(result.status).toBe('error');
    expect(result.error).toMatch(/permission denied|HTTP 403/i);
    expect(result.copiedKeys).toEqual([]);
  });

  it('aborts a source read still in flight at the deadline and writes nothing', async () => {
    // the first clock read fixes the deadline; every later one finds 30 ms of it left
    let reads = 0;
    const start = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (reads++ === 0 ? start : start + VAR_COPY_DEADLINE_MS - 30));
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => hangUntilAborted(init));
    vi.stubGlobal('fetch', fetchMock);

    const result = await copy(new NomadJobsService(new NomadClient({ ...config, timeoutMs: 60_000 })));

    expect(result.status).toBe('error');
    expect(result.error).toContain(`copy deadline of ${VAR_COPY_DEADLINE_MS}ms`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('NomadJobsService.start', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const stoppedJob = {
    ID: 'brokkr-bridge-a1b2c',
    Name: 'brokkr-bridge-a1b2c',
    Stop: true,
    Status: 'dead',
    Version: 7,
    TaskGroups: [{ Name: 'api', Tasks: [{ Name: 'bridge-api' }] }],
  };

  it('answers notFound when Nomad has no such job', async () => {
    stubJsonFetch(() => ({ status: 404, body: { message: 'job not found' } }));
    const result = await new NomadJobsService(new NomadClient(config)).start({ jobId: 'gone' });

    expect(result.status).toBe('error');
    expect(result.notFound).toBe(true);
    expect(result.wasStopped).toBe(false);
  });

  it('does not write when the job is not stopped', async () => {
    const fetchMock = stubJsonFetch(() => ({ status: 200, body: { ...stoppedJob, Stop: false, Status: 'running' } }));
    const result = await new NomadJobsService(new NomadClient(config)).start({ jobId: stoppedJob.ID });

    expect(result).toEqual({ status: 'ok', error: null, evalId: null, jobId: stoppedJob.ID, wasStopped: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('registers a stopped job again with Stop cleared and the rest of the definition kept', async () => {
    const fetchMock = stubJsonFetch((_url, init) =>
      init?.method === 'POST'
        ? { status: 200, body: { EvalID: 'eval-1', EvalCreateIndex: 1, JobModifyIndex: 2 } }
        : { status: 200, body: stoppedJob },
    );
    const result = await new NomadJobsService(new NomadClient(config)).start({ jobId: stoppedJob.ID });

    expect(result).toEqual({ status: 'ok', error: null, evalId: 'eval-1', jobId: stoppedJob.ID, wasStopped: true });
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(post).toBeDefined();
    expect(String(post?.[0])).toContain('/v1/jobs?');
    const body = JSON.parse(((post as unknown[])[1] as RequestInit).body as string) as { Job: Record<string, unknown> };
    expect(body.Job.Stop).toBe(false);
    expect(body.Job.ID).toBe(stoppedJob.ID);
    expect(body.Job.TaskGroups).toEqual(stoppedJob.TaskGroups);
  });

  it('returns an error result when the register is rejected', async () => {
    stubJsonFetch((_url, init) =>
      init?.method === 'POST' ? { status: 403, body: 'Permission denied' } : { status: 200, body: stoppedJob },
    );
    const result = await new NomadJobsService(new NomadClient(config)).start({ jobId: stoppedJob.ID });

    expect(result.status).toBe('error');
    expect(result.notFound).toBe(false);
    expect(result.error).toMatch(/permission denied|HTTP 403/i);
  });
});
