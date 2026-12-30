import type { FailedReadReason } from '@repo/redfish-identity';
import {
  CHASSIS,
  IDENTITY_VECTORS,
  MANAGER,
  mutateTree,
  SERVICE_ROOT,
  SYSTEM,
  SYSTEMS,
  vectorOf,
} from '@repo/redfish-identity/testing';
import { describe, expect, it } from 'vitest';

import type { RedfishRequester } from '../../transport/requester.js';
import { probeTree } from './probe-tree.js';

const DELL = 'dell/idrac9/r760xa';
const INTERFACES = `${SYSTEM}/EthernetInterfaces`;
const EXPANDED_INTERFACES = `${INTERFACES}?$expand=*($levels=1)`;
const NIC_ONE = `${INTERFACES}/1`;
const NIC_TWO = `${INTERFACES}/2`;

const BASEBOARD = '/redfish/v1/Systems/HGX_Baseboard_0';
const BASEBOARD_MANAGER = '/redfish/v1/Managers/HGX_BMC_0';
const BASEBOARD_INTERFACES = `${BASEBOARD}/EthernetInterfaces`;
const HOST_UUID = '00000000-0000-8000-8000-000000000001';
const BASEBOARD_UUID = '00000000-0000-8000-8000-0000000000bb';

const BASEBOARD_FIRST = mutateTree(vectorOf(DELL).tree, [
  { path: SYSTEMS, replace: { Members: [{ '@odata.id': BASEBOARD }, { '@odata.id': SYSTEM }] } },
  { path: SYSTEM, patch: { UUID: HOST_UUID, EthernetInterfaces: { '@odata.id': INTERFACES } } },
  { path: EXPANDED_INTERFACES, replace: { Members: [{ '@odata.id': NIC_ONE, MACAddress: '02:00:00:00:00:01' }] } },
  {
    path: BASEBOARD,
    replace: {
      UUID: BASEBOARD_UUID,
      EthernetInterfaces: { '@odata.id': BASEBOARD_INTERFACES },
      Links: { ManagedBy: [{ '@odata.id': BASEBOARD_MANAGER }] },
    },
  },
  { path: BASEBOARD_MANAGER, replace: { Model: 'HGX BMC', FirmwareVersion: 'HGX-22.10' } },
  {
    path: `${BASEBOARD_INTERFACES}?$expand=*($levels=1)`,
    replace: { Members: [{ '@odata.id': `${BASEBOARD_INTERFACES}/1`, MACAddress: '02:00:00:00:00:bb' }] },
  },
]);

function answer(status: number, text: string): RedfishRequester {
  return () => Promise.resolve({ status, text, headers: {} });
}

describe('identity read budget', () => {
  it.for(IDENTITY_VECTORS)(
    '$name reads four documents, five when the stack reads a Chassis',
    async ({ tree, expected }) => {
      const { queried } = await probeTree(tree);
      const readsChassis = expected.stack === 'supermicro' || expected.stack === 'supermicro-openbmc';

      expect(queried).toHaveLength(readsChassis ? 5 : 4);
      expect(new Set(queried).size).toBe(queried.length);
      expect(queried.filter((path) => /Processors|FirmwareInventory/.test(path))).toEqual([]);
    },
  );

  it('reads the Manager from System.Links.ManagedBy, never from Managers.Members[0]', async () => {
    const { queried, identity } = await probeTree(vectorOf('ami/bmc/38810600').tree);

    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, SYSTEM, '/redfish/v1/Managers/Self']);
    expect(identity.raw.managerModel).toBe('38810600');
  });

  it('follows lowercase links with href members on iLO 4', async () => {
    const { queried } = await probeTree(vectorOf('hp/ilo4/dl360').tree);

    expect(queried).toEqual([
      '/redfish/v1/',
      '/redfish/v1/Systems/',
      '/redfish/v1/Systems/1/',
      '/redfish/v1/Managers/1/',
    ]);
  });

  it('reads the Chassis last and only for a stack that records a board generation', async () => {
    const { queried } = await probeTree(vectorOf('supermicro/aspeed/sys-421ge-nbrt').tree);

    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, SYSTEM, MANAGER, CHASSIS]);
  });
});

describe('host system selection', () => {
  it('reads the host System and its Manager when an accelerator baseboard is listed first', async () => {
    const { queried, identity } = await probeTree(BASEBOARD_FIRST);

    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, SYSTEM, MANAGER]);
    expect(identity.resolvedStack).toBe('idrac9');
    expect(identity.raw.managerModel).toBe('16G Monolithic');
  });

  it('answers the system uuid and host nic macs from the host System, not the baseboard', async () => {
    const { probe } = await probeTree(BASEBOARD_FIRST);

    expect(await probe.findSystemUuid()).toBe(HOST_UUID);
    expect(await probe.findHostNicMacs()).toEqual(['02:00:00:00:00:01']);
  });

  it('falls back to the first member when no member is a host system', async () => {
    const tree = mutateTree(BASEBOARD_FIRST, [
      { path: SYSTEMS, replace: { Members: [{ '@odata.id': BASEBOARD }, { '@odata.id': '/redfish/v1/Systems/UBB' }] } },
    ]);
    const { probe, queried } = await probeTree(tree);

    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, BASEBOARD, BASEBOARD_MANAGER]);
    expect(await probe.findSystemUuid()).toBe(BASEBOARD_UUID);
  });
});

describe('failed identity reads', () => {
  it('treats a top-level error body as a failed read', async () => {
    const tree = mutateTree(vectorOf(DELL).tree, [
      { path: MANAGER, replace: { error: { '@Message.ExtendedInfo': [{ MessageId: 'Base.1.0.InternalError' }] } } },
    ]);
    const { identity } = await probeTree(tree);

    expect(identity.resolvedStack).toBe('unknown');
    expect(identity.warning).toEqual({
      code: 'identityUnreadable',
      document: 'manager',
      path: MANAGER,
      reason: 'httpError',
    });
    expect(identity.raw.serviceRootVendor).toBe('Dell');
    expect(identity.raw.systemModel).toBe('PowerEdge R760xa');
  });

  it('reports a System the BMC does not serve as httpError', async () => {
    const { identity } = await probeTree(mutateTree(vectorOf(DELL).tree, [{ path: SYSTEM, remove: true }]));

    expect(identity.warning).toEqual({
      code: 'identityUnreadable',
      document: 'system',
      path: SYSTEM,
      reason: 'httpError',
    });
  });

  it.each([
    ['no answer', 'noResponse', () => Promise.reject(new Error('socket hang up'))],
    ['an error status without a top-level error', 'httpError', answer(401, '{"Message":"Unauthorized"}')],
    ['an XML page', 'notJson', answer(200, '<?xml version="1.0"?><html/>')],
    ['an HTML page with an error status', 'notJson', answer(503, '<html>Service Unavailable</html>')],
    ['an empty JSON object', 'unreadable', answer(200, '{}')],
  ] satisfies [string, FailedReadReason, RedfishRequester][])(
    'reports %s to the Manager read as %s',
    async (_answer, reason, requester) => {
      const { identity } = await probeTree(vectorOf(DELL).tree, SERVICE_ROOT, { [MANAGER]: requester });

      expect(identity.resolvedStack).toBe('unknown');
      expect(identity.warning).toEqual({ code: 'identityUnreadable', document: 'manager', path: MANAGER, reason });
    },
  );

  it('reports a System without ManagedBy as linkMissing', async () => {
    const tree = mutateTree(vectorOf(DELL).tree, [{ path: SYSTEM, patch: { Links: { Chassis: [] } } }]);
    const { identity, queried } = await probeTree(tree);

    expect(identity.warning).toEqual({
      code: 'identityUnreadable',
      document: 'manager',
      path: null,
      reason: 'linkMissing',
    });
    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, SYSTEM]);
  });

  it('reports a body that is not a JSON object as unreadable', async () => {
    const { identity } = await probeTree(mutateTree(vectorOf(DELL).tree, [{ path: SYSTEMS, replace: [] }]));

    expect(identity.warning).toEqual({
      code: 'identityUnreadable',
      document: 'systems',
      path: SYSTEMS,
      reason: 'unreadable',
    });
  });

  it('reads nothing when discovery found no ServiceRoot', async () => {
    const { identity, queried } = await probeTree(vectorOf(DELL).tree, null);

    expect(queried).toEqual([]);
    expect(identity.warning).toEqual({
      code: 'identityUnreadable',
      document: 'serviceRoot',
      path: null,
      reason: 'linkMissing',
    });
  });

  it('keeps the stack and leaves platformGeneration unknown when the Chassis read fails', async () => {
    const tree = mutateTree(vectorOf('supermicro/aspeed/sys-421ge-nbrt').tree, [{ path: CHASSIS, remove: true }]);
    const { identity } = await probeTree(tree);

    expect(identity.resolvedStack).toBe('supermicro');
    expect(identity.warning).toBeNull();
    expect(identity.platformGeneration).toEqual({ value: 'unknown', source: 'chassis', raw: null });
  });
});

describe('identity port', () => {
  it('findSystemUuid answers from the probed System without another GET', async () => {
    const tree = mutateTree(vectorOf(DELL).tree, [
      { path: SYSTEM, patch: { UUID: '00000000-0000-8000-8000-000000000001' } },
    ]);
    const { probe, queried } = await probeTree(tree);
    const reads = queried.length;

    expect(await probe.findSystemUuid()).toBe('00000000-0000-8000-8000-000000000001');
    expect(queried).toHaveLength(reads);
  });

  it('findHostNicMacs follows each link stub when the BMC ignores $expand', async () => {
    const tree = mutateTree(vectorOf(DELL).tree, [
      { path: SYSTEM, patch: { EthernetInterfaces: { '@odata.id': INTERFACES } } },
      { path: INTERFACES, replace: { Members: [{ '@odata.id': NIC_ONE }, { '@odata.id': NIC_TWO }] } },
      { path: NIC_ONE, replace: { MACAddress: '02:00:00:00:00:01' } },
      { path: NIC_TWO, replace: { MACAddress: '02:00:00:00:00:02' } },
    ]);
    const { probe, queried } = await probeTree(tree);
    const reads = queried.length;

    expect(await probe.findHostNicMacs()).toEqual(['02:00:00:00:00:01', '02:00:00:00:00:02']);
    expect(queried.slice(reads)).toEqual([SYSTEM, EXPANDED_INTERFACES, NIC_ONE, NIC_TWO]);
  });

  it('findHostNicMacs costs no stub GET when the BMC honors $expand', async () => {
    const tree = mutateTree(vectorOf(DELL).tree, [
      { path: SYSTEM, patch: { EthernetInterfaces: { '@odata.id': INTERFACES } } },
      {
        path: EXPANDED_INTERFACES,
        replace: {
          Members: [
            { '@odata.id': NIC_ONE, MACAddress: '02:00:00:00:00:01' },
            { '@odata.id': NIC_TWO, MACAddress: '02:00:00:00:00:02' },
          ],
        },
      },
    ]);
    const { probe, queried } = await probeTree(tree);
    const reads = queried.length;

    expect(await probe.findHostNicMacs()).toEqual(['02:00:00:00:00:01', '02:00:00:00:00:02']);
    expect(queried.slice(reads)).toEqual([SYSTEM, EXPANDED_INTERFACES]);
  });

  it('findHostNicMacs reads nothing when the probe found no System', async () => {
    const { probe, queried } = await probeTree(mutateTree(vectorOf(DELL).tree, [{ path: SYSTEMS, remove: true }]));
    const reads = queried.length;

    expect(await probe.findHostNicMacs()).toEqual([]);
    expect(queried).toHaveLength(reads);
  });
});
