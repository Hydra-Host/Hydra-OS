import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliClient } from '../../client.js';
import { updateMemberRole } from '../members.js';

function stubHubError(status: number, message: string, error: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ statusCode: status, message, error }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
}

describe('updateMemberRole error handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const client = () => createCliClient('http://hub.test', { apiKey: 'key' });

  it('reports a missing membership as not found', async () => {
    stubHubError(404, 'Member not found', 'Not Found');

    await expect(updateMemberRole(client(), 'user-id', 'Member')).rejects.toThrow('Member not found: user-id');
  });

  it('reports a hidden requested role 404 without claiming the member is missing', async () => {
    stubHubError(404, 'Role not found', 'Not Found');

    const call = updateMemberRole(client(), 'membership-id', 'Member');

    await expect(call).rejects.toThrow('Role not found: Member');
    await expect(call).rejects.not.toThrow('Member not found');
  });

  it('surfaces the 403 message when the member holds a managed role', async () => {
    stubHubError(403, 'Members with a managed role cannot be modified through this flow', 'Forbidden');

    const call = updateMemberRole(client(), 'membership-id', 'Member');

    await expect(call).rejects.toThrow('Members with a managed role cannot be modified through this flow');
    await expect(call).rejects.not.toThrow('Member not found');
  });
});
