import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JsonRecord } from '../vendor/base/base.js';
import { RedfishDevice } from '../vendor/base/base.js';
import { RedfishBootHandler } from '../vendor/base/boot.js';
import '../vendor/base/register-brands.js';

interface FetchCall {
  method: string;
  endpoint: string;
}

interface Harness {
  device: RedfishDevice;
  handler: RedfishBootHandler;
  queue: (response: JsonRecord) => void;
  calls: FetchCall[];
}

const SYSTEM_ENDPOINT = '/redfish/v1/Systems/1';
const MANAGER_ENDPOINT = '/redfish/v1/Managers/1';

const VENDORS: Array<[vendor: string, controller: string, model: string]> = [
  ['dell', 'idrac9', 'r750'],
  ['hpe', 'ilo5', 'dl380'],
  ['lenovo', 'xcc', 'sr650'],
  ['supermicro', 'x13', 'sys-421ge'],
  ['aivres', 'ast2600', 'kr6288-x2-a0-r0-00'],
  ['ami', 'megarac', 'generic'],
  ['cisco', 'cbmc', 'ucsc-c240'],
];

function buildHarness(vendor: string, controller: string, model: string): Harness {
  const device = new RedfishDevice('test-job', 'dev-1', '10.0.0.1', 'root', 'pw');
  device.vendor = vendor;
  device.controller = controller;
  device.model = model;
  device.systemEndpoint = SYSTEM_ENDPOINT;
  device.managerEndpoint = MANAGER_ENDPOINT;
  const handler = new RedfishBootHandler(device, 'test-job');
  const queued: JsonRecord[] = [];
  const calls: FetchCall[] = [];
  vi.spyOn(handler, 'fetch').mockImplementation(async (method, endpoint) => {
    calls.push({ method, endpoint });
    return queued.shift() ?? {};
  });
  return { device, handler, queue: (r) => queued.push(r), calls };
}

function queueInterfaces(h: Harness, members: JsonRecord[]): void {
  h.queue({ EthernetInterfaces: { '@odata.id': `${SYSTEM_ENDPOINT}/EthernetInterfaces` } });
  h.queue({ Members: members });
}

const HOST_NICS: JsonRecord[] = [
  { Id: 'NIC.1', LinkStatus: 'LinkUp', MACAddress: 'AA:BB:CC:DD:EE:01', PermanentMACAddress: 'AA:BB:CC:DD:EE:01' },
  { Id: 'NIC.2', LinkStatus: 'LinkDown', MACAddress: 'aa-bb-cc-dd-ee-02' },
  { Id: 'NIC.3', MACAddress: null, PermanentMACAddress: 'AABBCCDDEE03' },
  { Id: 'NIC.4', LinkStatus: 'LinkDown' },
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RedfishBootHandler.findHostNicMacs', () => {
  it.each(VENDORS)('%s %s %s walks the system EthernetInterfaces and keeps every link state', async (v, c, m) => {
    const h = buildHarness(v, c, m);
    queueInterfaces(h, HOST_NICS);

    const macs = await h.handler.findHostNicMacs();

    expect(macs).toEqual(['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02', 'aa:bb:cc:dd:ee:03']);
    expect(h.calls.map((call) => call.endpoint)).toEqual([
      SYSTEM_ENDPOINT,
      `${SYSTEM_ENDPOINT}/EthernetInterfaces?$expand=*($levels=1)`,
    ]);
  });

  it('cisco reads the manager for active interfaces but the system for host MACs', async () => {
    const h = buildHarness('cisco', 'cbmc', 'ucsc-c240');
    h.queue({ EthernetInterfaces: { '@odata.id': `${MANAGER_ENDPOINT}/EthernetInterfaces` } });
    h.queue({ Members: [{ Id: 'MGMT', LinkStatus: 'LinkUp', MACAddress: '00:11:22:33:44:55' }] });
    queueInterfaces(h, HOST_NICS);

    const active = await h.handler.findActiveInterfaces();
    const macs = await h.handler.findHostNicMacs();

    expect(active.map((iface) => iface['Id'])).toEqual(['MGMT']);
    expect(macs).toEqual(['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02', 'aa:bb:cc:dd:ee:03']);
    expect(h.calls.map((call) => call.endpoint)).toEqual([
      MANAGER_ENDPOINT,
      `${MANAGER_ENDPOINT}/EthernetInterfaces?$expand=*($levels=1)`,
      SYSTEM_ENDPOINT,
      `${SYSTEM_ENDPOINT}/EthernetInterfaces?$expand=*($levels=1)`,
    ]);
  });

  it('returns [] when the system exposes no EthernetInterfaces collection', async () => {
    const h = buildHarness('dell', 'idrac9', 'r750');
    h.queue({});

    expect(await h.handler.findHostNicMacs()).toEqual([]);
    expect(h.calls.map((call) => call.endpoint)).toEqual([SYSTEM_ENDPOINT]);
  });

  it('skips an all-zero MAC, such as the Redfish host interface of a Supermicro X12', async () => {
    const h = buildHarness('supermicro', 'ast2600', 'sys-820gh-tnr2');
    queueInterfaces(h, [
      {
        Id: 'ToManager',
        Name: 'Host Ethernet Interface',
        MACAddress: '00:00:00:00:00:00',
        PermanentMACAddress: '00:00:00:00:00:00',
      },
    ]);

    expect(await h.handler.findHostNicMacs()).toEqual([]);
  });

  it('keeps the real MACs beside an all-zero one', async () => {
    const h = buildHarness('supermicro', 'ast2600', 'sys-820gh-tnr2');
    queueInterfaces(h, [{ Id: 'ToManager', MACAddress: '00:00:00:00:00:00' }, ...HOST_NICS]);

    expect(await h.handler.findHostNicMacs()).toEqual(['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02', 'aa:bb:cc:dd:ee:03']);
  });

  it('follows each member link, in order, when the BMC answers $expand with stubs', async () => {
    const h = buildHarness('ami', 'megarac', 'generic');
    const collection = `${SYSTEM_ENDPOINT}/EthernetInterfaces`;
    h.queue({ EthernetInterfaces: { '@odata.id': collection } });
    h.queue({ Members: [{ '@odata.id': `${collection}/eth0` }, { '@odata.id': `${collection}/eth1` }] });
    h.queue({ Id: 'eth0', LinkStatus: 'LinkDown', MACAddress: '52:54:00:da:00:05' });
    h.queue({ Id: 'eth1', PermanentMACAddress: '52:54:00:DA:00:06' });

    const macs = await h.handler.findHostNicMacs();

    expect(macs).toEqual(['52:54:00:da:00:05', '52:54:00:da:00:06']);
    expect(h.calls.map((call) => call.endpoint)).toEqual([
      SYSTEM_ENDPOINT,
      `${collection}?$expand=*($levels=1)`,
      `${collection}/eth0`,
      `${collection}/eth1`,
    ]);
  });

  it('fetches only the stub members of a partially expanded collection', async () => {
    const h = buildHarness('dell', 'idrac9', 'r750');
    const collection = `${SYSTEM_ENDPOINT}/EthernetInterfaces`;
    h.queue({ EthernetInterfaces: { '@odata.id': collection } });
    h.queue({
      Members: [
        { '@odata.id': `${collection}/NIC.1`, Id: 'NIC.1', MACAddress: null, PermanentMACAddress: 'aa:bb:cc:dd:ee:01' },
        { '@odata.id': `${collection}/NIC.2` },
        { Id: 'NIC.3', LinkStatus: 'LinkDown' },
      ],
    });
    h.queue({ Id: 'NIC.2', MACAddress: 'aa:bb:cc:dd:ee:02' });

    const macs = await h.handler.findHostNicMacs();

    expect(macs).toEqual(['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02']);
    expect(h.calls.map((call) => call.endpoint)).toEqual([
      SYSTEM_ENDPOINT,
      `${collection}?$expand=*($levels=1)`,
      `${collection}/NIC.2`,
    ]);
  });

  it('drops identifiers that are not 48-bit MACs', async () => {
    const h = buildHarness('dell', 'idrac9', 'r750');
    queueInterfaces(h, [
      { Id: 'IB.1', MACAddress: '00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33' },
      { Id: 'NIC.1', MACAddress: 'aa:bb:cc:dd:ee:ff' },
    ]);

    expect(await h.handler.findHostNicMacs()).toEqual(['aa:bb:cc:dd:ee:ff']);
  });
});

describe('RedfishBootHandler.findSystemUuid', () => {
  it('reads the uuid of a sushy-shaped system resource with one GET', async () => {
    const h = buildHarness('ami', 'megarac', 'generic');
    h.queue({
      '@odata.id': SYSTEM_ENDPOINT,
      Id: '9824ba56-e2b5-5aac-a051-9c545ac4df92',
      UUID: '9824ba56-e2b5-5aac-a051-9c545ac4df92',
      EthernetInterfaces: { '@odata.id': `${SYSTEM_ENDPOINT}/EthernetInterfaces` },
    });

    expect(await h.handler.findSystemUuid()).toBe('9824ba56-e2b5-5aac-a051-9c545ac4df92');
    expect(h.calls).toEqual([{ method: 'GET', endpoint: SYSTEM_ENDPOINT }]);
  });

  it.each<JsonRecord>([{}, { UUID: null }, { UUID: 42 }])('returns null when the system carries no uuid string: %j', async (system) => {
    const h = buildHarness('dell', 'idrac9', 'r750');
    h.queue(system);

    expect(await h.handler.findSystemUuid()).toBeNull();
  });
});
