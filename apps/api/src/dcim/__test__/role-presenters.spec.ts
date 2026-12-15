import { CduSchema, PatchPanelSchema, PduSchema, RackBrushSchema, RouterSchema, SwitchSchema } from '@repo/api-client';
import {
  Airflow,
  CduPowerStatus,
  DeviceRole,
  DeviceStatus,
  PduPowerStatus,
  Prisma,
  RackFace,
  RouterPowerStatus,
  SwitchPowerStatus,
} from '@repo/database';
import { deviceSpecColumnsFixture } from '@repo/device-domain/testing';
import { describe, expect, it } from 'vitest';
import { CduPresenter } from '../cdu/cdu.presenter';
import { CduRecord } from '../cdu/cdu.record';
import { PatchPanelPresenter } from '../patch-panel/patch-panel.presenter';
import { PatchPanelRecord } from '../patch-panel/patch-panel.record';
import { PduPresenter } from '../pdu/pdu.presenter';
import { PduRecord } from '../pdu/pdu.record';
import { RackBrushPresenter } from '../rack-brush/rack-brush.presenter';
import { RackBrushRecord } from '../rack-brush/rack-brush.record';
import { RouterPresenter } from '../router/router.presenter';
import { RouterRecord } from '../router/router.record';
import { SwitchPresenter } from '../switch/switch.presenter';
import { SwitchRecord } from '../switch/switch.record';

const tags = [{ id: '7a0c8f5e-1f0b-4d5e-9a51-0d9a3f1c2b11', name: 'leaf-pod-a', slug: 'leaf-pod-a', color: '#10b981' }];
const extras = { tags, cables: 4 };

const device = {
  ...deviceSpecColumnsFixture,
  id: '0b6c9a52-8a6f-4b0e-9d2e-5f8e1c7a3b21',
  name: 'phx1-leaf-01',
  status: DeviceStatus.ACTIVE,
  systemSerial: 'MT2241X01234',
  assetTag: 'HH-00412',
  description: 'Pod A leaf',
  supplierId: '4c1e9b7a-2d3f-4a5b-8c6d-7e8f9a0b1c2d',
  zone: {
    id: '9e2d7c4b-5a6f-4e1d-8b3c-2a1f0e9d8c7b',
    name: 'PHX1',
    uuidSuffix: 'd8c7b',
    region: { id: '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9', name: 'US West' },
  },
  supplier: { id: '4c1e9b7a-2d3f-4a5b-8c6d-7e8f9a0b1c2d', name: 'Hydra Host' },
  deviceModel: {
    id: '6d5c4b3a-2918-4f7e-8d6c-5b4a39281706',
    manufacturer: { id: '7e6d5c4b-3a29-4180-9e7d-6c5b4a392817', name: 'Nvidia' },
    model: 'SN2201',
    heightU: 1,
  },
  rackAssignment: {
    position: new Prisma.Decimal(36),
    face: RackFace.FRONT,
    heightU: 1,
    rack: { id: '3a2b1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d', name: 'R15' },
  },
  primaryIp4: null,
  primaryIp6: null,
  oobIp: null,
  _count: {
    interfaces: 48,
    consolePorts: 1,
    consoleServerPorts: 0,
    powerPorts: 2,
    powerOutlets: 0,
    frontPorts: 0,
    rearPorts: 0,
  },
};

const core = {
  status: DeviceStatus.ACTIVE,
  serial: 'MT2241X01234',
  assetTag: 'HH-00412',
  description: 'Pod A leaf',
  zone: device.zone,
  supplier: device.supplier,
  deviceModel: device.deviceModel,
  rackAssignment: { rack: device.rackAssignment.rack, position: 36, face: RackFace.FRONT, heightU: 1 },
  tags,
  counts: { ...device._count, cables: 4 },
};

describe('role presenters', () => {
  it('fills the shared core on a switch read and matches the contract', () => {
    const record = SwitchRecord.fromRow({
      ...device,
      role: DeviceRole.Switch,
      switch: {
        id: 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e',
        switchRole: 'leaf',
        fabric: 'east-west',
        portCount: 48,
        powerStatus: SwitchPowerStatus.On,
      },
    });

    const body = SwitchPresenter.toResponse(record.data, extras);

    expect(body).toMatchObject({ ...core, switchRole: 'leaf', fabric: 'east-west', portCount: 48 });
    expect(SwitchSchema.parse(body)).toEqual(body);
  });

  it('fills the shared core on a router read and matches the contract', () => {
    const record = RouterRecord.fromRow({
      ...device,
      role: DeviceRole.Router,
      router: {
        id: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
        routerType: 'border',
        bgpAsn: 64512n,
        powerStatus: RouterPowerStatus.On,
      },
    });

    const body = RouterPresenter.toResponse(record.data, extras);

    expect(body).toMatchObject({ ...core, routerType: 'border', bgpAsn: 64512 });
    expect(RouterSchema.parse(body)).toEqual(body);
  });

  it('fills the shared core on a 0U PDU read and matches the contract', () => {
    const record = PduRecord.fromRow({
      ...device,
      role: DeviceRole.PDU,
      rackAssignment: { ...device.rackAssignment, position: null, heightU: 0 },
      pdu: {
        id: 'd1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a',
        outletCount: 24,
        ratedAmperage: 30,
        voltageType: '208V',
        powerStatus: PduPowerStatus.On,
        switchable: true,
      },
    });

    const body = PduPresenter.toResponse(record.data, extras);

    expect(body.rackAssignment).toEqual({
      rack: device.rackAssignment.rack,
      position: null,
      face: RackFace.FRONT,
      heightU: 0,
    });
    expect(body).toMatchObject({ outletCount: 24, ratedAmperage: 30, voltageType: '208V', switchable: true });
    expect(PduSchema.parse(body)).toEqual(body);
  });

  it('fills the shared core on a CDU read and matches the contract', () => {
    const record = CduRecord.fromRow({
      ...device,
      role: DeviceRole.CDU,
      cdu: {
        id: 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b',
        coolantType: 'glycol',
        ratedFlowRateLpm: 120.5,
        ratedThermalCapacityKw: 400,
        airflow: Airflow.FrontToRear,
        powerStatus: CduPowerStatus.On,
      },
    });

    const body = CduPresenter.toResponse(record.data, extras);

    expect(body).toMatchObject({ ...core, coolantType: 'glycol', ratedFlowRateLpm: 120.5 });
    expect(CduSchema.parse(body)).toEqual(body);
  });

  it('fills the shared core on a patch panel read with its ports counted and no power status', () => {
    const record = PatchPanelRecord.fromRow({
      ...device,
      role: DeviceRole.PatchPanel,
      _count: { ...device._count, interfaces: 0, consolePorts: 0, powerPorts: 0, frontPorts: 24, rearPorts: 24 },
      patchPanel: { id: 'f1a2b3c4-d5e6-4f7a-8b9c-0d1e2f3a4b5c', panelType: 'fiber', portCount: 24, rackUnitHeight: 1 },
    });

    const body = PatchPanelPresenter.toResponse(record.data, extras);

    expect(body).toMatchObject({ panelType: 'fiber', portCount: 24, rackUnitHeight: 1 });
    expect(body.counts).toMatchObject({ frontPorts: 24, rearPorts: 24, cables: 4 });
    expect(body).not.toHaveProperty('powerStatus');
    expect(PatchPanelSchema.parse(body)).toEqual(body);
  });

  it('fills the shared core on a rack brush read and matches the contract', () => {
    const record = RackBrushRecord.fromRow({
      ...device,
      role: DeviceRole.RackBrush,
      rackBrush: { id: 'a2b3c4d5-e6f7-4a8b-9c0d-1e2f3a4b5c6d', brushMaterial: 'nylon', rackUnitHeight: 2 },
    });

    const body = RackBrushPresenter.toResponse(record.data, extras);

    expect(body).toMatchObject({ ...core, brushMaterial: 'nylon', rackUnitHeight: 2 });
    expect(RackBrushSchema.parse(body)).toEqual(body);
  });
});
