import { BadGatewayException, Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type DatabaseRef, RedisCloudApiClient, RedisCloudDatabaseNotActiveError } from '../rediscloud-api-client';
import { RedisCloudPlanModeException } from '../rediscloud-mode';

const config = {
  apiBaseUrl: 'https://api.redislabs.com/v1',
  apiKey: 'key-abc',
  apiSecret: 'secret-xyz',
  subscriptionName: 'sub',
  databaseName: 'db',
  kek: 'a'.repeat(64),
  mode: 'apply' as const,
  adminOrganizationId: '',
};

const database: DatabaseRef = { subscriptionId: 7, databaseId: 20, planType: 'pro' };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function taskResponse(status: string, extra: Record<string, unknown> = {}) {
  return jsonResponse({ taskId: 'task-1', status, ...extra });
}

function completedTask(resourceId: number) {
  return jsonResponse({ taskId: 'task-1', status: 'processing-completed', response: { resourceId } });
}

function databaseStatus(status: string) {
  return jsonResponse({ databaseId: database.databaseId, status });
}

// Overrides the poll backoff so task- and database-polling paths run without real delays.
class TestRedisCloudApiClient extends RedisCloudApiClient {
  protected override sleep(): Promise<void> {
    return Promise.resolve();
  }
}

function makeClient() {
  return new TestRedisCloudApiClient(config);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RedisCloudApiClient.createAclUser', () => {
  it('waits for the database to be active, then posts to /acl/users, polls the task, and returns the resource id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValueOnce(taskResponse('received'))
      .mockResolvedValueOnce(taskResponse('processing-in-progress'))
      .mockResolvedValueOnce(completedTask(77));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    const userId = await client.createAclUser('zone-a', 'zone-a', 'pw', database);

    expect(userId).toBe(77);
    const [statusUrl, statusInit] = fetchMock.mock.calls[0] ?? [];
    expect(statusUrl).toBe('https://api.redislabs.com/v1/subscriptions/7/databases/20');
    expect(statusInit.method).toBe('GET');
    const [postUrl, postInit] = fetchMock.mock.calls[1] ?? [];
    expect(postUrl).toBe('https://api.redislabs.com/v1/acl/users');
    expect(postInit.method).toBe('POST');
    expect(postInit.headers['x-api-key']).toBe('key-abc');
    expect(postInit.headers['x-api-secret-key']).toBe('secret-xyz');
    expect(JSON.parse(postInit.body)).toEqual({ name: 'zone-a', role: 'zone-a', password: 'pw' });
    const [pollUrl, pollInit] = fetchMock.mock.calls[2] ?? [];
    expect(pollUrl).toBe('https://api.redislabs.com/v1/tasks/task-1');
    expect(pollInit.method).toBe('GET');
  });

  it('polls the database status until active, only issuing the create afterward', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active-change-pending'))
      .mockResolvedValueOnce(databaseStatus('active-change-pending'))
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValueOnce(completedTask(77));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).resolves.toBe(77);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.slice(0, 3).map(([url]) => url)).toEqual([
      'https://api.redislabs.com/v1/subscriptions/7/databases/20',
      'https://api.redislabs.com/v1/subscriptions/7/databases/20',
      'https://api.redislabs.com/v1/subscriptions/7/databases/20',
    ]);
    // The create (POST) is the last call, after the database read active.
    const [, createInit] = fetchMock.mock.calls[3] ?? [];
    expect(createInit.method).toBe('POST');
  });

  it('gives up with RedisCloudDatabaseNotActiveError and never sends the create', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => Promise.resolve(databaseStatus('active-change-pending'))),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      RedisCloudDatabaseNotActiveError,
    );
  });

  it('never calls fetch when the signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database, controller.signal)).rejects.toThrow(
      'cancelled',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops waiting as soon as the signal is aborted mid-poll, without sending the create', async () => {
    const realClient = new RedisCloudApiClient(config);
    const controller = new AbortController();
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(databaseStatus('active-change-pending')));
    vi.stubGlobal('fetch', fetchMock);

    const waiting = realClient.createAclUser('zone-a', 'zone-a', 'pw', database, controller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort(new Error('cancelled'));

    // node:timers/promises setTimeout always rejects an aborted wait with a generic AbortError,
    // not the abort reason, so only the error identity is asserted here.
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves the resource id from the nested resource envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(databaseStatus('active'))
        .mockResolvedValue(
          jsonResponse({ taskId: 'task-1', status: 'processing-completed', response: { resource: { id: 88 } } }),
        ),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).resolves.toBe(88);
  });

  it('throws BadGatewayException when the task ends in processing-error', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(databaseStatus('active'))
        .mockResolvedValue(
          taskResponse('processing-error', { response: { error: 'GENERAL_FAILURE', additionalInfo: 'boom' } }),
        ),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('parses a real processing-error task (string error code) without throwing a Zod validation error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(
        taskResponse('processing-error', {
          response: { error: 'ACL_USER_NOT_FOUND', additionalInfo: 'User not found' },
        }),
      ),
    );

    const client = makeClient();
    // Fails with BadGatewayException (the intended error path), not a Zod parse error, proving
    // the schema accepts the real flat string-enum `error` shape.
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('throws BadGatewayException when a completed task carries no resource id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(taskResponse('processing-completed')),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('throws BadGatewayException when the task never completes', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(databaseStatus('active'))
        .mockImplementation(() => Promise.resolve(taskResponse('processing-in-progress'))),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('returns the resource id when the task completes on the final allowed poll', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        calls += 1;
        if (calls === 1) return Promise.resolve(databaseStatus('active'));
        return Promise.resolve(calls - 1 >= 61 ? completedTask(99) : taskResponse('processing-in-progress'));
      }),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).resolves.toBe(99);
  });

  it('throws BadGatewayException on a non-ok response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(jsonResponse({ message: 'denied' }, 403)),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('throws BadGatewayException and warns with the path when the submit response is not a task envelope', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(jsonResponse({ name: 'zone-a' })),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('RedisCloud /acl/users returned an unexpected response'),
    );
  });

  it('throws BadGatewayException when a task poll response is not a task envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(databaseStatus('active'))
        .mockResolvedValueOnce(taskResponse('received'))
        .mockResolvedValueOnce(jsonResponse({ message: 'gone' })),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('throws BadGatewayException when RedisCloud is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockRejectedValue(new Error('ECONNREFUSED')),
    );

    const client = makeClient();
    await expect(client.createAclUser('zone-a', 'zone-a', 'pw', database)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});

describe('RedisCloudApiClient.updateAclUser', () => {
  it('waits for the database to be active, then puts the role and password to /acl/users/:id and polls the task', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValueOnce(taskResponse('received'))
      .mockResolvedValueOnce(taskResponse('processing-completed'));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.updateAclUser(77, 'zone-a', 'pw', database)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [statusUrl] = fetchMock.mock.calls[0] ?? [];
    expect(statusUrl).toBe('https://api.redislabs.com/v1/subscriptions/7/databases/20');
    const [putUrl, putInit] = fetchMock.mock.calls[1] ?? [];
    expect(putUrl).toBe('https://api.redislabs.com/v1/acl/users/77');
    expect(putInit.method).toBe('PUT');
    expect(JSON.parse(putInit.body)).toEqual({ role: 'zone-a', password: 'pw' });
    const [pollUrl, pollInit] = fetchMock.mock.calls[2] ?? [];
    expect(pollUrl).toBe('https://api.redislabs.com/v1/tasks/task-1');
    expect(pollInit.method).toBe('GET');
  });

  it('throws BadGatewayException when the update task ends in processing-error', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(databaseStatus('active'))
        .mockResolvedValue(taskResponse('processing-error', { response: { error: 'ACL_USER_NOT_FOUND' } })),
    );

    const client = makeClient();
    await expect(client.updateAclUser(77, 'zone-a', 'pw', database)).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('throws BadGatewayException and warns with the path when the response is not a task envelope', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(jsonResponse({ name: 'zone-a' })),
    );

    const client = makeClient();
    await expect(client.updateAclUser(77, 'zone-a', 'pw', database)).rejects.toBeInstanceOf(BadGatewayException);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('RedisCloud /acl/users/77 returned an unexpected response'),
    );
  });

  it('never calls fetch when the signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const client = makeClient();
    await expect(client.updateAclUser(77, 'zone-a', 'pw', database, controller.signal)).rejects.toThrow(
      'cancelled',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('RedisCloudApiClient.updateAclRule', () => {
  it('waits until the database is active, then puts the name and rule to /acl/redisRules/:id and polls the task', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active-change-pending'))
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValueOnce(taskResponse('received'))
      .mockResolvedValueOnce(taskResponse('processing-completed'));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.updateAclRule(10, 'zone-a', '+@all ~zone-a:*', database)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.slice(0, 2).map(([url, init]) => [url, init.method])).toEqual([
      ['https://api.redislabs.com/v1/subscriptions/7/databases/20', 'GET'],
      ['https://api.redislabs.com/v1/subscriptions/7/databases/20', 'GET'],
    ]);
    const [putUrl, putInit] = fetchMock.mock.calls[2] ?? [];
    expect(putUrl).toBe('https://api.redislabs.com/v1/acl/redisRules/10');
    expect(putInit.method).toBe('PUT');
    expect(JSON.parse(putInit.body)).toEqual({ name: 'zone-a', redisRule: '+@all ~zone-a:*' });
    const [pollUrl, pollInit] = fetchMock.mock.calls[3] ?? [];
    expect(pollUrl).toBe('https://api.redislabs.com/v1/tasks/task-1');
    expect(pollInit.method).toBe('GET');
  });

  it('throws BadGatewayException when the update task ends in processing-error', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(databaseStatus('active'))
        .mockResolvedValue(taskResponse('processing-error', { response: { error: 'ACL_REDIS_RULE_INVALID' } })),
    );

    const client = makeClient();
    await expect(client.updateAclRule(10, 'zone-a', 'bogus', database)).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('never calls fetch when the signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const client = makeClient();
    await expect(client.updateAclRule(10, 'zone-a', '+@all', database, controller.signal)).rejects.toThrow(
      'cancelled',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('RedisCloudApiClient.deleteAclUser', () => {
  it('resolves normally when the resource is already gone (404)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(new Response(null, { status: 404 })),
    );

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).resolves.toBeUndefined();
  });

  it('resolves without polling when the delete returns an empty body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/users/9');
    expect(init.method).toBe('DELETE');
  });

  it('polls the async delete task to completion when the delete returns a task envelope', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValueOnce(taskResponse('received'))
      .mockResolvedValueOnce(completedTask(9));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).resolves.toBeUndefined();
    const [pollUrl, pollInit] = fetchMock.mock.calls[2] ?? [];
    expect(pollUrl).toBe('https://api.redislabs.com/v1/tasks/task-1');
    expect(pollInit.method).toBe('GET');
  });

  it('throws BadGatewayException when the async delete task fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(taskResponse('processing-error')),
    );

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('treats a not-found processing-error task as a successful deletion (by error code)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(
        taskResponse('processing-error', {
          response: { error: 'ACL_USER_NOT_FOUND', additionalInfo: 'ACL user not found' },
        }),
      ),
    );

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).resolves.toBeUndefined();
  });

  it('treats a not-found processing-error task as a successful deletion for a role error code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(
        taskResponse('processing-error', {
          response: { error: 'ACL_ROLE_NOT_FOUND', additionalInfo: 'ACL role not found' },
        }),
      ),
    );

    const client = makeClient();
    await expect(client.deleteAclRole(9, database)).resolves.toBeUndefined();
  });

  it('treats a not-found processing-error task as a successful deletion (by additionalInfo text)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(
        taskResponse('processing-error', {
          response: { additionalInfo: 'The requested ACL user does not exist' },
        }),
      ),
    );

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).resolves.toBeUndefined();
  });

  it('throws BadGatewayException on a non-404 delete failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(new Response('boom', { status: 500 })),
    );

    const client = makeClient();
    await expect(client.deleteAclUser(9, database)).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('never calls fetch when the signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const client = makeClient();
    await expect(client.deleteAclUser(9, database, controller.signal)).rejects.toThrow('cancelled');
    await expect(client.deleteAclRole(9, database, controller.signal)).rejects.toThrow('cancelled');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('RedisCloudApiClient.createAclRule', () => {
  it('posts to /acl/redisRules without waiting on the database, and returns the created rule id', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(taskResponse('received')).mockResolvedValueOnce(completedTask(11));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    expect(await client.createAclRule('zone-a-rule', '+@read ~zone-a:*')).toBe(11);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/redisRules');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'zone-a-rule', redisRule: '+@read ~zone-a:*' });
  });

  it('throws BadGatewayException and warns with the path when the submit response is not a task envelope', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ name: 'zone-a-rule' })));

    const client = makeClient();
    await expect(client.createAclRule('zone-a-rule', '+@read')).rejects.toBeInstanceOf(BadGatewayException);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('RedisCloud /acl/redisRules returned an unexpected response'),
    );
  });
});

describe('RedisCloudApiClient.createAclRole', () => {
  it('waits for the database, then posts to /acl/roles binding the rule to the target database', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(databaseStatus('active')).mockResolvedValue(completedTask(22));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    expect(await client.createAclRole('zone-a-role', 'zone-a-rule', database)).toBe(22);
    const [statusUrl] = fetchMock.mock.calls[0] ?? [];
    expect(statusUrl).toBe('https://api.redislabs.com/v1/subscriptions/7/databases/20');
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/roles');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      name: 'zone-a-role',
      redisRules: [{ ruleName: 'zone-a-rule', databases: [{ subscriptionId: 7, databaseId: 20 }] }],
    });
  });
});

describe('RedisCloudApiClient.deleteAclRole', () => {
  it('waits for the database, then deletes via DELETE /acl/roles/:id and tolerates a 404', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(databaseStatus('active'))
      .mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.deleteAclRole(22, database)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/roles/22');
    expect(init.method).toBe('DELETE');
  });
});

describe('RedisCloudApiClient.deleteAclRule', () => {
  it('deletes via DELETE /acl/redisRules/:id without waiting on the database, and tolerates a 404', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.deleteAclRule(11)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/redisRules/11');
    expect(init.method).toBe('DELETE');
  });
});

describe('RedisCloudApiClient.getDatabaseStatus', () => {
  it('reads the status from the database endpoint for the given plan type', async () => {
    const fetchMock = vi.fn().mockResolvedValue(databaseStatus('active'));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.getDatabaseStatus(database)).resolves.toBe('active');
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/subscriptions/7/databases/20');
    expect(init.method).toBe('GET');
  });

  it('uses the fixed path for an essentials database', async () => {
    const fetchMock = vi.fn().mockResolvedValue(databaseStatus('active'));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await client.getDatabaseStatus({ subscriptionId: 2, databaseId: 9, planType: 'fixed' });
    const [url] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/fixed/subscriptions/2/databases/9');
  });

  it('throws BadGatewayException and warns with the path when the status shape is wrong', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ databaseId: 20 })));

    const client = makeClient();
    await expect(client.getDatabaseStatus(database)).rejects.toBeInstanceOf(BadGatewayException);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('RedisCloud /subscriptions/7/databases/20 returned an unexpected response'),
    );
  });
});

describe('RedisCloudApiClient.listAclUsers', () => {
  it('fetches /acl/users and returns the users array', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ users: [{ id: 30, name: 'brokkr-spoke-z1' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.listAclUsers()).resolves.toEqual([{ id: 30, name: 'brokkr-spoke-z1' }]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/users');
    expect(init.method).toBe('GET');
  });

  it('throws BadGatewayException and warns with the path when the shape is wrong', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ users: 'nope' })));

    const client = makeClient();
    await expect(client.listAclUsers()).rejects.toBeInstanceOf(BadGatewayException);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('RedisCloud /acl/users returned an unexpected response'));
  });
});

describe('RedisCloudApiClient.listAclRoles', () => {
  it('fetches /acl/roles and returns the roles array with their database bindings', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        roles: [
          {
            id: 20,
            name: 'brokkr-spoke-z1',
            redisRules: [{ databases: [{ subscriptionId: 7, databaseId: 8 }] }],
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.listAclRoles()).resolves.toEqual([
      {
        id: 20,
        name: 'brokkr-spoke-z1',
        redisRules: [{ databases: [{ subscriptionId: 7, databaseId: 8 }] }],
      },
    ]);
    const [url] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/roles');
  });

  it('defaults redisRules and databases to an empty array when absent', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ roles: [{ id: 20, name: 'brokkr-spoke-z1' }] })));

    const client = makeClient();
    await expect(client.listAclRoles()).resolves.toEqual([{ id: 20, name: 'brokkr-spoke-z1', redisRules: [] }]);
  });
});

describe('RedisCloudApiClient.listAclRules', () => {
  it('fetches /acl/redisRules and returns the rules array', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ redisRules: [{ id: 10, name: 'brokkr-spoke-z1', acl: '+@all ~z1:*' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.listAclRules()).resolves.toEqual([{ id: 10, name: 'brokkr-spoke-z1', acl: '+@all ~z1:*' }]);
    const [url] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/acl/redisRules');
  });
});

describe('RedisCloudApiClient.resolveSubscription', () => {
  it('returns a Pro match without querying the Essentials endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        subscriptions: [
          { id: 1, name: 'other' },
          { id: 2, name: 'target' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.resolveSubscription('target')).resolves.toEqual({ id: 2, planType: 'pro' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/subscriptions');
    expect(init.method).toBe('GET');
  });

  it('searches Pro first, then resolves a subscription listed only under /fixed/subscriptions as fixed', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ subscriptions: [{ id: 1, name: 'other' }] }))
      .mockResolvedValueOnce(jsonResponse({ subscriptions: [{ id: 5, name: 'target' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.resolveSubscription('target')).resolves.toEqual({ id: 5, planType: 'fixed' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://api.redislabs.com/v1/subscriptions',
      'https://api.redislabs.com/v1/fixed/subscriptions',
    ]);
  });

  it('prefers a Pro subscription over a same-named Essentials one', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ subscriptions: [{ id: 2, name: 'target' }] }))
      .mockResolvedValueOnce(jsonResponse({ subscriptions: [{ id: 5, name: 'target' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.resolveSubscription('target')).resolves.toEqual({ id: 2, planType: 'pro' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls through to Essentials when the Pro list body is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(jsonResponse({ subscriptions: [{ id: 5, name: 'target' }] })),
    );

    const client = makeClient();
    await expect(client.resolveSubscription('target')).resolves.toEqual({ id: 5, planType: 'fixed' });
  });

  it('falls through to Essentials when the Pro list omits the subscriptions key', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ accountId: 1 }))
        .mockResolvedValueOnce(jsonResponse({ subscriptions: [{ id: 5, name: 'target' }] })),
    );

    const client = makeClient();
    await expect(client.resolveSubscription('target')).resolves.toEqual({ id: 5, planType: 'fixed' });
  });

  it('throws BadGatewayException when neither Pro nor Essentials has the subscription', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ subscriptions: [] })));
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.resolveSubscription('missing')).rejects.toBeInstanceOf(BadGatewayException);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws BadGatewayException and warns with the path when the subscription list shape is wrong', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ subscriptions: 'nope' })));

    const client = makeClient();
    await expect(client.resolveSubscription('target')).rejects.toBeInstanceOf(BadGatewayException);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('RedisCloud /subscriptions returned an unexpected response'),
    );
  });
});

describe('RedisCloudApiClient.resolveDatabase', () => {
  it('flatMaps across Pro subscription groups and returns the matching database', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        subscription: [
          { subscriptionId: 7, databases: [{ databaseId: 10, name: 'other' }] },
          {
            subscriptionId: 7,
            databases: [
              { databaseId: 20, name: 'target', publicEndpoint: 'redis-20.example.com:1234', security: { enableTls: true } },
              { databaseId: 30, name: 'also-other' },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.resolveDatabase({ id: 7, planType: 'pro' }, 'target')).resolves.toEqual({
      databaseId: 20,
      publicEndpoint: 'redis-20.example.com:1234',
      tls: true,
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/subscriptions/7/databases');
    expect(init.method).toBe('GET');
  });

  it('fetches the databases of an Essentials subscription from /fixed/subscriptions/{id}/databases', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ subscription: { subscriptionId: 7, databases: [{ databaseId: 20, name: 'target' }] } }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = makeClient();
    await expect(client.resolveDatabase({ id: 7, planType: 'fixed' }, 'target')).resolves.toEqual({
      databaseId: 20,
      publicEndpoint: undefined,
      tls: false,
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.redislabs.com/v1/fixed/subscriptions/7/databases');
    expect(init.method).toBe('GET');
  });

  it('rejects a database list keyed by id, which neither plan type returns', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ subscription: { databases: [{ id: 20, name: 'target' }] } })),
    );

    const client = makeClient();
    await expect(client.resolveDatabase({ id: 7, planType: 'fixed' }, 'target')).rejects.toThrow();
  });

  it('throws BadGatewayException and warns with the path when a database entry lacks databaseId', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ subscription: { databases: [{ id: 10, name: 'target' }] } })),
    );

    const client = makeClient();
    await expect(client.resolveDatabase({ id: 7, planType: 'pro' }, 'target')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('RedisCloud /subscriptions/7/databases returned an unexpected response'),
    );
  });

  it('throws BadGatewayException when no database matches across any group', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          subscription: [{ databases: [{ databaseId: 10, name: 'other' }] }, { databases: [] }],
        }),
      ),
    );

    const client = makeClient();
    await expect(client.resolveDatabase({ id: 7, planType: 'pro' }, 'missing')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});

describe('RedisCloudApiClient in plan mode', () => {
  const planClient = () => new TestRedisCloudApiClient({ ...config, mode: 'plan' });

  it('refuses every write before it leaves the process', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = planClient();

    await expect(client.createAclRule('r', 'cmd')).rejects.toBeInstanceOf(RedisCloudPlanModeException);
    await expect(client.deleteAclRule(1)).rejects.toBeInstanceOf(RedisCloudPlanModeException);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still reads', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ users: [] })));

    await expect(planClient().listAclUsers()).resolves.toEqual([]);
  });
});
