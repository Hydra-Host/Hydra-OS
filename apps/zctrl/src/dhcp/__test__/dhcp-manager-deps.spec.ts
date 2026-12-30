// Pins the source rule DhcpServerService falls back to when no acceptSource is injected.
import { describe, expect, it } from 'vitest';

import { resolveDhcpManagerDeps } from '../dhcp-manager-deps.js';
import { makeRuntimeConfig } from './test-factories.js';

describe('resolveDhcpManagerDeps acceptSource default', () => {
  it('admits loopback and private sources and refuses a public one', () => {
    const { acceptSource } = resolveDhcpManagerDeps({ config: makeRuntimeConfig() });
    expect({
      loopback: acceptSource('127.0.0.1'),
      private: acceptSource('10.0.0.10'),
      mapped: acceptSource('::ffff:192.168.1.4'),
      public: acceptSource('192.0.2.9'),
    }).toStrictEqual({ loopback: true, private: true, mapped: true, public: false });
  });

  it('keeps an injected predicate', () => {
    const { acceptSource } = resolveDhcpManagerDeps({
      config: makeRuntimeConfig(),
      acceptSource: (address) => address === '192.0.2.9',
    });
    expect({ injected: acceptSource('192.0.2.9'), private: acceptSource('10.0.0.10') }).toStrictEqual({
      injected: true,
      private: false,
    });
  });
});
