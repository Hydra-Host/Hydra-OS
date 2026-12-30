// Proves the TftpServer built by buildTftpServerDeps admits sources through the atom-served CIDR holder.
// The manager, wrapper and server classes are captured so no port is bound.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TftpManagerDeps } from '../../tftp/tftp-manager.service.js';
import type { TftpServerFactory } from '../../tftp/tftp-wrapper.js';
import { resetAtomServedIpsForTests, setAtomServedIps } from '../atom-served-ips-holder.js';
import { buildTftpServerDeps } from '../tftp-server-factory.js';

const captured = vi.hoisted(() => {
  const managerDeps: TftpManagerDeps[] = [];
  const serverFactories: TftpServerFactory[] = [];
  const serverOptions: Array<{ acceptSource?: (address: string) => boolean }> = [];
  return { managerDeps, serverFactories, serverOptions };
});

vi.mock('../../tftp/tftp-manager.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tftp/tftp-manager.service.js')>();
  class CapturingManager {
    constructor(deps: TftpManagerDeps) {
      captured.managerDeps.push(deps);
    }
  }
  return { ...actual, TFTPServerManager: CapturingManager };
});

vi.mock('../../tftp/tftp-wrapper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tftp/tftp-wrapper.js')>();
  class CapturingWrapper {
    constructor(_config: unknown, _jobId: string, deps: { serverFactory: TftpServerFactory }) {
      captured.serverFactories.push(deps.serverFactory);
    }
  }
  return { ...actual, AsyncTftpyServerWrapper: CapturingWrapper };
});

vi.mock('../../tftp/tftp-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tftp/tftp-server.js')>();
  class CapturingServer {
    constructor(options: { acceptSource?: (address: string) => boolean }) {
      captured.serverOptions.push(options);
    }
  }
  return { ...actual, TftpServer: CapturingServer };
});

function builtAcceptSource(): (address: string) => boolean {
  captured.managerDeps.length = 0;
  captured.serverFactories.length = 0;
  captured.serverOptions.length = 0;
  buildTftpServerDeps().createManager('job-pin');
  const [deps] = captured.managerDeps;
  if (deps === undefined) throw new Error('manager not constructed');
  deps.createWrapper({ tftpRootDir: '/tftp', host: '127.0.0.1', port: 0 }, 'job-pin');
  const [factory] = captured.serverFactories;
  if (factory === undefined) throw new Error('wrapper not constructed');
  factory('job-pin', null, '/tftp');
  const [options] = captured.serverOptions;
  if (options?.acceptSource === undefined) throw new Error('server built without acceptSource');
  return options.acceptSource;
}

afterEach(() => {
  resetAtomServedIpsForTests();
});

describe('tftp server factory source rule', () => {
  it('admits private sources and refuses a public one while no subnet is served', () => {
    const acceptSource = builtAcceptSource();
    expect({
      private: acceptSource('10.0.0.5'),
      mapped: acceptSource('::ffff:10.0.0.5'),
      documentation: acceptSource('192.0.2.9'),
    }).toStrictEqual({ private: true, mapped: true, documentation: false });
  });

  it('reads the served subnets per request from the same server instance', () => {
    const acceptSource = builtAcceptSource();
    const before = acceptSource('192.0.2.9');
    setAtomServedIps([], ['192.0.2.0/24']);
    expect({ before, served: acceptSource('192.0.2.9'), unserved: acceptSource('203.0.113.7') }).toStrictEqual({
      before: false,
      served: true,
      unserved: false,
    });
  });
});
