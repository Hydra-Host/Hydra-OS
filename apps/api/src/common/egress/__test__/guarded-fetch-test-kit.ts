import type { LookupAddress } from 'node:dns';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect } from 'vitest';
import type { EgressPolicy } from '../egress-policy';
import { GuardedFetchError, type GuardedFetchRequestRules } from '../guarded-fetch';

export const HOST = 'idp.example.test';
export const LOOPBACK: LookupAddress = { address: '127.0.0.1', family: 4 };
export const DISCOVERY: GuardedFetchRequestRules = { requireJson: true, forwardAuthorization: false };

/** A policy for a loopback server: one port, and 127.0.0.1 as the one public address. */
export function loopbackPolicy(port: number, overrides: Partial<EgressPolicy> = {}): EgressPolicy {
  return {
    allowAll: false,
    allowHttp: false,
    trustedOrigins: new Set(),
    allowedPorts: new Set([port]),
    isDeniedAddress: (address) => address !== '127.0.0.1',
    ...overrides,
  };
}

const servers: HttpServer[] = [];

/** Starts a server on a loopback port and keeps it for `closeServers`. */
export async function listenOnLoopback(server: HttpServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port }: AddressInfo = server.address() as AddressInfo;
  return port;
}

export async function closeServers(): Promise<void> {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
}

export async function refusalOf(attempt: Promise<unknown>): Promise<{ reason: string; detail: string }> {
  const error: unknown = await attempt.then(
    () => new Error('the request was not refused'),
    (rejection: unknown) => rejection,
  );
  expect(error).toBeInstanceOf(GuardedFetchError);
  const { reason, detail } = error as GuardedFetchError;
  return { reason, detail };
}
