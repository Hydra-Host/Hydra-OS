// Proves the ICMP factory is provided once and shared, and the ICMP controller is registered once, in the real AppModule.
// DeviceHealthCheckModule reaches the factory through the service module, not the controller module.
import { Global, Module } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { withEnv } from '../../../__test__/env-guard.js';
import { AppModule } from '../../../app.module.js';
import { DeviceHealthCheckModule } from '../../../device-health-check/device-health-check.module.js';
import { ATOM_FETCHER } from '../../../zctrl-network/netplan-atom.service.js';
import { MonitoringIcmpServiceModule } from '../icmp-service.module.js';
import { MonitoringIcmpController } from '../icmp.controller.js';
import { MonitoringIcmpModule } from '../icmp.module.js';
import { ICMP_SERVICE_FACTORY } from '../icmp.types.js';

describe('ICMP module split', () => {
  withEnv('BRIDGE_ORCHESTRATOR_ENABLED', 'true');

  it('registers one ICMP factory provider and one ICMP controller, shared by both consumers', async () => {
    @Global()
    @Module({
      providers: [{ provide: ATOM_FETCHER, useValue: { getAtom: async () => null } }],
      exports: [ATOM_FETCHER],
    })
    class AtomFetcherTestModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [AtomFetcherTestModule, await AppModule.withPluginBackends()],
    }).compile();
    try {
      const modules = [...moduleRef.get(ModulesContainer).values()];
      const importsOf = (target: unknown): string[] =>
        [...(modules.find((module) => module.metatype === target)?.imports ?? [])].map((m) => m.metatype?.name ?? '');

      expect(modules.filter((m) => m.providers.has(ICMP_SERVICE_FACTORY)).map((m) => m.metatype?.name)).toEqual([
        'MonitoringIcmpServiceModule',
      ]);
      expect(modules.filter((m) => m.controllers.has(MonitoringIcmpController)).map((m) => m.metatype?.name)).toEqual([
        'MonitoringIcmpModule',
      ]);
      expect(importsOf(DeviceHealthCheckModule)).toContain('MonitoringIcmpServiceModule');
      expect(importsOf(DeviceHealthCheckModule)).not.toContain('MonitoringIcmpModule');
      expect(importsOf(MonitoringIcmpModule)).toContain('MonitoringIcmpServiceModule');
      expect(moduleRef.select(MonitoringIcmpServiceModule).get(ICMP_SERVICE_FACTORY)).toBe(
        moduleRef.get(ICMP_SERVICE_FACTORY, { strict: false }),
      );
    } finally {
      await moduleRef.close();
    }
  });
});
