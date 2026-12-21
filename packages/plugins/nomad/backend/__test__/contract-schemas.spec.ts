import { describe, expect, it } from 'vitest';

import {
  NomadAllocsQuerySchema,
  NomadAllocsResultSchema,
  NomadDispatchRequestSchema,
  NomadDispatchResultSchema,
  NomadJobQuerySchema,
  NomadJobReadResultSchema,
  NomadJobRequestSchema,
  NomadLogsQuerySchema,
  NomadLogsResultSchema,
  NomadNodesQuerySchema,
  NomadNodesResultSchema,
  NomadPlanResultSchema,
  NomadStartupStatusSchema,
  NomadStopRequestSchema,
  NomadStopResultSchema,
  NomadSubmitResultSchema,
  NomadValidateResultSchema,
  NomadVarExistsRequestSchema,
  NomadVarExistsResultSchema,
  NomadVarDeleteRequestSchema,
  NomadVarDeleteResultSchema,
  NomadStartRequestSchema,
  NomadStartResultSchema,
  NomadVarCopyRequestSchema,
  NomadVarCopyResultSchema,
  NomadVarMergeRequestSchema,
  NomadVarMergeResultSchema,
  NomadVarUpsertRequestSchema,
  NomadVarUpsertResultSchema,
  NOMAD_VAR_EXISTS_MAX_PATHS,
} from '../../schemas';

describe('nomad contract schemas', () => {
  it('accepts a valid validate result and rejects a bad one', () => {
    expect(() => NomadValidateResultSchema.parse({ status: 'ok', warnings: null, jobId: 'job-1' })).not.toThrow();
    expect(() => NomadValidateResultSchema.parse({ status: 'nope' })).toThrow();
  });

  it('accepts a valid plan result and rejects missing failedPlacements', () => {
    expect(() =>
      NomadPlanResultSchema.parse({
        status: 'ok',
        error: null,
        diffSummary: 'plan edited',
        failedPlacements: false,
        warnings: null,
        jobId: 'job-1',
      }),
    ).not.toThrow();
    expect(() => NomadPlanResultSchema.parse({ status: 'ok' })).toThrow();
  });

  it('accepts a valid submit result and rejects missing evalId', () => {
    expect(() =>
      NomadSubmitResultSchema.parse({
        status: 'ok',
        error: null,
        evalId: 'eval-1',
        jobId: 'job-1',
        submittedAt: '2026-07-30T00:00:00.000Z',
      }),
    ).not.toThrow();
    expect(() => NomadSubmitResultSchema.parse({ status: 'ok', jobId: 'x' })).toThrow();
  });

  it('accepts a valid stop request/result and rejects missing purge on result', () => {
    expect(() => NomadStopRequestSchema.parse({ jobId: 'job-1', purge: true })).not.toThrow();
    expect(() =>
      NomadStopResultSchema.parse({
        status: 'ok',
        error: null,
        evalId: 'eval-1',
        jobId: 'job-1',
        purge: false,
      }),
    ).not.toThrow();
    expect(() => NomadStopResultSchema.parse({ status: 'ok', evalId: null, jobId: 'x' })).toThrow();
  });

  it('accepts a valid startup status and rejects a bad stage', () => {
    expect(() =>
      NomadStartupStatusSchema.parse({
        stage: 'running',
        done: true,
        ok: true,
        tasks: [],
        failures: [],
        softTimeoutReached: false,
        message: null,
      }),
    ).not.toThrow();
    expect(() =>
      NomadStartupStatusSchema.parse({
        stage: 'bogus',
        done: true,
        ok: true,
        tasks: [],
        failures: [],
        softTimeoutReached: false,
      }),
    ).toThrow();
  });

  it('accepts a valid allocs result and rejects a query missing jobId', () => {
    expect(() => NomadAllocsQuerySchema.parse({ jobId: 'facts/dispatch-1-a' })).not.toThrow();
    expect(() => NomadAllocsQuerySchema.parse({})).toThrow();
    expect(() =>
      NomadAllocsResultSchema.parse({
        status: 'ok',
        error: null,
        jobId: 'facts/dispatch-1-a',
        allocs: [
          {
            id: 'alloc-1',
            name: null,
            nodeId: 'node-1',
            nodeName: 'client-a',
            clientStatus: 'complete',
            taskGroup: 'collect',
            tasks: [{ task: 'collect', state: 'dead', failed: false, finishedAt: null }],
            createTime: 1,
            modifyTime: 2,
          },
        ],
      }),
    ).not.toThrow();
  });

  it('accepts a valid job read result and rejects a query missing jobId', () => {
    expect(() => NomadJobQuerySchema.parse({ jobId: 'zone-bridge', namespace: 'brokkr' })).not.toThrow();
    expect(() => NomadJobQuerySchema.parse({})).toThrow();
    expect(() =>
      NomadJobReadResultSchema.parse({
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
                config: { image: 'registry.example/app:1' },
                resources: { cpu: 500, memoryMB: 256 },
                env: { PORT: '80' },
              },
            ],
          },
        ],
      }),
    ).not.toThrow();
    expect(() => NomadJobReadResultSchema.parse({ status: 'ok', jobId: 'x' })).toThrow();
  });

  it('accepts a valid dispatch request/result and rejects missing jobId', () => {
    expect(() =>
      NomadDispatchRequestSchema.parse({ jobId: 'facts', meta: { zone_id: 'z' }, payload: 'p' }),
    ).not.toThrow();
    expect(() => NomadDispatchRequestSchema.parse({ meta: {} })).toThrow();
    expect(() =>
      NomadDispatchResultSchema.parse({
        status: 'ok',
        error: null,
        dispatchedJobId: 'facts/dispatch-1-a',
        evalId: 'eval-1',
        jobId: 'facts',
      }),
    ).not.toThrow();
    expect(() => NomadDispatchResultSchema.parse({ status: 'ok', jobId: 'facts' })).toThrow();
  });

  it('applies logs query defaults and coerces offset from a query string', () => {
    const parsed = NomadLogsQuerySchema.parse({ allocId: 'alloc-1', task: 'collect', offset: '4096' });
    expect(parsed).toEqual({
      allocId: 'alloc-1',
      task: 'collect',
      type: 'stdout',
      origin: 'end',
      offset: 4096,
    });
    expect(() => NomadLogsQuerySchema.parse({ allocId: 'alloc-1' })).toThrow();
    expect(() =>
      NomadLogsResultSchema.parse({
        status: 'ok',
        error: null,
        text: 'log line\n',
        allocId: 'alloc-1',
        task: 'collect',
        type: 'stdout',
        origin: 'end',
        offset: 16_384,
      }),
    ).not.toThrow();
  });

  it('accepts a valid nodes result and rejects a node missing id', () => {
    expect(() => NomadNodesQuerySchema.parse({ nodeId: 'node-1' })).not.toThrow();
    expect(() =>
      NomadNodesResultSchema.parse({
        status: 'ok',
        error: null,
        nodes: [
          {
            id: 'node-1',
            name: 'client-a',
            status: 'ready',
            schedulingEligibility: 'eligible',
            datacenter: 'dc1',
            nodePool: 'default',
            address: '10.0.0.5',
            version: '1.8.0',
            drivers: { docker: { detected: true, healthy: true } },
            meta: null,
          },
        ],
      }),
    ).not.toThrow();
    expect(() => NomadNodesResultSchema.parse({ status: 'ok', nodes: [{ name: 'missing-id' }] })).toThrow();
  });

  it('var-upsert request enforces the path grammar and non-empty items', () => {
    expect(() =>
      NomadVarUpsertRequestSchema.parse({
        path: 'brokkr-bridge/gitlab-tokens/read-deploy',
        items: { username: 'deploy-bot', token: 't' },
        namespace: 'brokkr-bridge',
      }),
    ).not.toThrow();
    expect(() => NomadVarUpsertRequestSchema.parse({ path: '/leading/slash', items: { a: 'b' } })).toThrow();
    expect(() => NomadVarUpsertRequestSchema.parse({ path: 'trailing/slash/', items: { a: 'b' } })).toThrow();
    expect(() => NomadVarUpsertRequestSchema.parse({ path: 'bad path', items: { a: 'b' } })).toThrow();
    expect(() => NomadVarUpsertRequestSchema.parse({ path: 'ok/path', items: {} })).toThrow();
  });

  it('var-upsert result carries status + path and no value fields', () => {
    const parsed = NomadVarUpsertResultSchema.parse({ status: 'written', path: 'brokkr-bridge/env', error: null });
    expect(Object.keys(parsed).sort()).toEqual(['error', 'path', 'status']);
    expect(() => NomadVarUpsertResultSchema.parse({ status: 'nope', path: 'x', error: null })).toThrow();
  });

  it('var-exists request enforces the path grammar on every entry and bounds the batch', () => {
    expect(() =>
      NomadVarExistsRequestSchema.parse({
        paths: ['brokkr-bridge/env', 'brokkr-bridge/gitlab-tokens/read-deploy'],
        namespace: 'brokkr-bridge',
      }),
    ).not.toThrow();
    expect(() => NomadVarExistsRequestSchema.parse({ paths: [] })).toThrow();
    expect(() => NomadVarExistsRequestSchema.parse({ paths: ['ok/path', '/leading/slash'] })).toThrow();
    expect(() => NomadVarExistsRequestSchema.parse({ paths: ['bad path'] })).toThrow();
    expect(() =>
      NomadVarExistsRequestSchema.parse({
        paths: Array.from({ length: NOMAD_VAR_EXISTS_MAX_PATHS + 1 }, (_v, i) => `p/${i}`),
      }),
    ).toThrow();
  });

  it('var-exists result carries status + path lists and no value fields', () => {
    const parsed = NomadVarExistsResultSchema.parse({
      status: 'ok',
      present: ['brokkr-bridge/env'],
      missing: [],
      error: null,
    });
    expect(Object.keys(parsed).sort()).toEqual(['error', 'missing', 'present', 'status']);
    expect(() => NomadVarExistsResultSchema.parse({ status: 'ok', present: [], missing: [] })).toThrow();
    expect(() =>
      NomadVarExistsResultSchema.parse({ status: 'ok', present: [{ path: 'x', items: {} }], missing: [], error: null }),
    ).toThrow();
  });

  it('var routes refuse dot segments, which a URL client would normalize onto another variable', () => {
    for (const path of ['acl/../token', './x', 'a/./b', 'a/..']) {
      expect(() => NomadVarUpsertRequestSchema.parse({ path, items: { a: 'b' } }), path).toThrow();
      expect(() => NomadVarMergeRequestSchema.parse({ path, items: { a: 'b' } }), path).toThrow();
    }
    expect(() => NomadVarMergeRequestSchema.parse({ path: 'a/b.c/..d', items: { a: 'b' } })).not.toThrow();
  });

  it('var-merge request enforces the path grammar and non-empty items, and takes keepExisting', () => {
    expect(() =>
      NomadVarMergeRequestSchema.parse({
        path: 'nomad/jobs/brokkr-zctrl-a1b2c/zone/zctrl',
        items: { redis_url: 'rediss://u:p@h:1' },
        namespace: 'brokkr-bridge',
        keepExisting: true,
      }),
    ).not.toThrow();
    expect(() => NomadVarMergeRequestSchema.parse({ path: '/leading', items: { a: 'b' } })).toThrow();
    expect(() => NomadVarMergeRequestSchema.parse({ path: 'ok/path', items: {} })).toThrow();
  });

  it('var-merge result carries status, path and changed key names, and no value fields', () => {
    const parsed = NomadVarMergeResultSchema.parse({
      status: 'written',
      path: 'brokkr-bridge/env',
      error: null,
      changedKeys: ['HH_ENV'],
    });
    expect(Object.keys(parsed).sort()).toEqual(['changedKeys', 'driftedKeys', 'error', 'path', 'status']);
    // A result from a hub that predates driftedKeys still parses, with none.
    expect(parsed.driftedKeys).toEqual([]);
    expect(() =>
      NomadVarMergeResultSchema.parse({ status: 'nope', path: 'x', error: null, changedKeys: [] }),
    ).toThrow();
  });

  it('var-copy request needs two safe paths, and its result has key names but no value field', () => {
    expect(() => NomadVarCopyRequestSchema.parse({ from: 'nomad/jobs/a', to: 'nomad/jobs/b' })).not.toThrow();
    expect(() => NomadVarCopyRequestSchema.parse({ from: 'a/../b', to: 'nomad/jobs/b' })).toThrow();
    expect(() => NomadVarCopyRequestSchema.parse({ from: 'a', to: '/b' })).toThrow();
    const parsed = NomadVarCopyResultSchema.parse({ status: 'copied', from: 'a', to: 'b', error: null, copiedKeys: ['K'] });
    expect(Object.keys(parsed).sort()).toEqual(['copiedKeys', 'error', 'from', 'status', 'to']);
    expect(() => NomadVarCopyResultSchema.parse({ status: 'nope', from: 'a', to: 'b', error: null, copiedKeys: [] })).toThrow();
  });

  it('start request needs a job id, and its result says whether the job was stopped', () => {
    expect(() => NomadStartRequestSchema.parse({ jobId: 'brokkr-bridge-a1b2c' })).not.toThrow();
    expect(() => NomadStartRequestSchema.parse({ jobId: '' })).toThrow();
    const parsed = NomadStartResultSchema.parse({ status: 'ok', evalId: 'e1', jobId: 'j', wasStopped: true });
    expect(parsed.wasStopped).toBe(true);
    expect(() => NomadStartResultSchema.parse({ status: 'ok', evalId: null, jobId: 'j' })).toThrow();
  });

  it('var-delete request takes an exact safe path and refuses traversal, and its result has no value field', () => {
    expect(() => NomadVarDeleteRequestSchema.parse({ path: 'nomad/jobs/j/zone/zctrl' })).not.toThrow();
    expect(() => NomadVarDeleteRequestSchema.parse({ path: 'nomad/jobs/../acl' })).toThrow();
    expect(() => NomadVarDeleteRequestSchema.parse({ path: '/leading' })).toThrow();
    expect(() => NomadVarDeleteRequestSchema.parse({ path: 'a/*' })).toThrow();
    const parsed = NomadVarDeleteResultSchema.parse({ status: 'deleted', path: 'a/b', error: null });
    expect(Object.keys(parsed).sort()).toEqual(['error', 'path', 'status']);
  });

  it('accepts job request with shipped id + variables', () => {
    expect(() =>
      NomadJobRequestSchema.parse({
        jobspecId: 'bridge-services',
        variables: { job_name: 'x', datacenter: 'dc1', zone_id: 'z', bridge_api_image: 'i' },
      }),
    ).not.toThrow();
  });
});
