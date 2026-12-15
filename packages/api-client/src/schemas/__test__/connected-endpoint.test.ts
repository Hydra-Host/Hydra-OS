import { describe, expect, it } from 'vitest';
import { ConnectedEndpointSchema, ConnectionSchema, DcimConsolePortSchema, DcimInterfaceSchema } from '../dcim';

const CABLE = { id: '11111111-1111-1111-1111-111111111111', label: 'C-42', status: 'CONNECTED' };
const PORT = { id: '22222222-2222-2222-2222-222222222222', name: 'swp1', type: 'INTERFACE' };
const DEVICE = { id: '33333333-3333-3333-3333-333333333333', name: 'leaf-01', role: 'Switch' };
const CIRCUIT = { id: '44444444-4444-4444-4444-444444444444', cid: 'CID-100', termSide: 'A' };

describe('ConnectedEndpointSchema', () => {
  it('parses cable, far port and device', () => {
    expect(ConnectedEndpointSchema.safeParse({ cable: CABLE, port: PORT, device: DEVICE, circuit: null }).success).toBe(
      true,
    );
  });

  it('rejects an unknown port type and extra keys', () => {
    expect(
      ConnectedEndpointSchema.safeParse({
        cable: CABLE,
        port: { ...PORT, type: 'NOT_A_PORT' },
        device: DEVICE,
        circuit: null,
      }).success,
    ).toBe(false);
    expect(
      ConnectedEndpointSchema.safeParse({ cable: CABLE, port: PORT, device: { ...DEVICE, zone: 'lab' }, circuit: null })
        .success,
    ).toBe(false);
  });

  it("parses a far PDU's switchable flag and primary IPv4, null meaning unknown or unset", () => {
    const ip = { id: '55555555-5555-5555-5555-555555555555', address: '10.4.0.17/16' };
    const end = (pdu: object) => ({ cable: CABLE, port: PORT, device: DEVICE, circuit: null, pdu });

    expect(ConnectedEndpointSchema.safeParse(end({ switchable: true, primaryIp4: ip })).success).toBe(true);
    expect(ConnectedEndpointSchema.safeParse(end({ switchable: null, primaryIp4: null })).success).toBe(true);
    expect(ConnectedEndpointSchema.safeParse(end({ switchable: true, primaryIp4: ip, model: 'x' })).success).toBe(
      false,
    );
  });

  it('parses a far end that lands on a circuit side', () => {
    expect(
      ConnectedEndpointSchema.safeParse({ cable: CABLE, port: PORT, device: null, circuit: CIRCUIT }).success,
    ).toBe(true);
  });

  it('rejects an unknown circuit side and extra circuit keys', () => {
    expect(
      ConnectedEndpointSchema.safeParse({
        cable: CABLE,
        port: PORT,
        device: null,
        circuit: { ...CIRCUIT, termSide: 'C' },
      }).success,
    ).toBe(false);
    expect(
      ConnectedEndpointSchema.safeParse({
        cable: CABLE,
        port: PORT,
        device: null,
        circuit: { ...CIRCUIT, zone: 'lab' },
      }).success,
    ).toBe(false);
  });
});

describe('ConnectionSchema', () => {
  it('parses the three path states', () => {
    expect(
      ConnectionSchema.safeParse({
        cable: CABLE,
        connectedEndpoint: { cable: CABLE, port: PORT, device: DEVICE, circuit: null },
        pathStatus: 'complete',
        occupied: true,
      }).success,
    ).toBe(true);
    expect(
      ConnectionSchema.safeParse({ cable: CABLE, connectedEndpoint: null, pathStatus: 'farEndMissing', occupied: true })
        .success,
    ).toBe(true);
    expect(
      ConnectionSchema.safeParse({ cable: null, connectedEndpoint: null, pathStatus: 'notCabled', occupied: false })
        .success,
    ).toBe(true);
  });

  it('rejects an unknown path status', () => {
    expect(
      ConnectionSchema.safeParse({ cable: null, connectedEndpoint: null, pathStatus: 'unknown', occupied: false })
        .success,
    ).toBe(false);
  });
});

describe('port schemas carry the connection fields', () => {
  it.each([DcimInterfaceSchema, DcimConsolePortSchema])('%#', (schema) => {
    const keys = Object.keys(schema.shape);
    expect(keys).toEqual(expect.arrayContaining(['cable', 'connectedEndpoint', 'pathStatus', 'occupied']));
  });
});
