// The zone controller and telegraf-manager both derive their device type from this schema, so it is the wire contract.
import { describe, expect, it } from 'vitest';

import { snmpV3ParamsSchema } from '../snmp-credentials';
import { hasTelegrafSecretReference } from '../telegraf-substitution';
import { targetDeviceSchema, targetsSnapshotEnvelopeSchema } from '../telegraf-targets';

const DEVICE = {
  device_id: 'pdu-1',
  kind: 'pdu',
  pdu_profile: 'apc',
  bmc_ip: '10.4.0.2',
  address_families: ['ipmi'],
  icmp_addresses: { ipmi: '10.4.0.2' },
  monitoring_tier: 'degraded',
  snmp_v3: { user: 'brokkr', auth_protocol: 'SHA256', priv_protocol: 'AES256' },
  snmp_community: null,
  switch_nos: 'cumulus',
  internal_name: 'PDU-A1',
  secrets_rev: 2,
};

describe('telegraf target descriptor', () => {
  it('keeps every field the zone controller pushes, so the manager sees what it resolved', () => {
    expect(targetDeviceSchema.parse(DEVICE)).toEqual(DEVICE);
  });

  it('keeps the devices of a snapshot unparsed so one invalid descriptor does not reject the rest', () => {
    const envelope = targetsSnapshotEnvelopeSchema.parse({ devices: [DEVICE, { device_id: 5 }] });
    expect(envelope.devices).toHaveLength(2);
    expect(targetDeviceSchema.safeParse(envelope.devices[0]).success).toBe(true);
    expect(targetDeviceSchema.safeParse(envelope.devices[1]).success).toBe(false);
  });

  it('drops a field outside the contract, rejects values neither side knows, and accepts the nullable fields as null', () => {
    expect(targetDeviceSchema.parse({ ...DEVICE, sensors_disabled: true })).not.toHaveProperty('sensors_disabled');
    expect(targetDeviceSchema.safeParse({ ...DEVICE, monitoring_tier: 'paused' }).success).toBe(false);
    expect(targetDeviceSchema.safeParse({ ...DEVICE, snmp_community: '' }).success).toBe(false);
    expect(targetDeviceSchema.safeParse({ ...DEVICE, switch_nos: 'not-a-nos' }).success).toBe(false);
    expect(targetDeviceSchema.parse({ ...DEVICE, switch_nos: null, snmp_v3: null })).toMatchObject({
      switch_nos: null,
      snmp_v3: null,
    });
  });

  it('keeps the flag of a refused snmp identity and rejects a non-boolean one', () => {
    expect(targetDeviceSchema.parse({ ...DEVICE, snmp_refused: true }).snmp_refused).toBe(true);
    expect(targetDeviceSchema.safeParse({ ...DEVICE, snmp_refused: 'yes' }).success).toBe(false);
  });

  it.each(['bmc.example.com', '10.0.0.1/24', 'fe80::1%eth0', '[::1]', '10.0.0.1\n', '', "10.0.0.1'"])(
    'rejects the address %j that is not an IP literal',
    (address) => {
      expect(targetDeviceSchema.safeParse({ ...DEVICE, bmc_ip: address }).success).toBe(false);
      expect(targetDeviceSchema.safeParse({ ...DEVICE, icmp_addresses: { ipmi: address } }).success).toBe(false);
    },
  );

  it('accepts IPv4 and IPv6 literals and a null management address', () => {
    expect(targetDeviceSchema.safeParse({ ...DEVICE, bmc_ip: '2001:db8::1' }).success).toBe(true);
    expect(targetDeviceSchema.safeParse({ ...DEVICE, bmc_ip: null }).success).toBe(true);
    expect(targetDeviceSchema.safeParse({ ...DEVICE, icmp_addresses: { private: '10.9.0.5' } }).success).toBe(true);
  });

  it('accepts only the ICMP family names the renderer knows', () => {
    expect(targetDeviceSchema.safeParse({ ...DEVICE, address_families: ['ipmi', 'private', 'public'] }).success).toBe(
      true,
    );
    expect(targetDeviceSchema.safeParse({ ...DEVICE, address_families: ['ipv4'] }).success).toBe(false);
    expect(targetDeviceSchema.safeParse({ ...DEVICE, icmp_addresses: { ipv4: '10.0.0.2' } }).success).toBe(false);
  });

  it.each(['a b', 'a"b', "a'b", 'a\nb', 'a]b', 'a/b', '', 'x'.repeat(129)])(
    'rejects the device id %j outside the identifier character set',
    (deviceId) => {
      expect(targetDeviceSchema.safeParse({ ...DEVICE, device_id: deviceId }).success).toBe(false);
    },
  );

  it.each(['5f1c3b1e-9d6f-4f27-8a52-0c1a2b3c4d5e', 'h100-0042', 'node.1_a:b'])(
    'accepts the device id %s',
    (deviceId) => {
      expect(targetDeviceSchema.safeParse({ ...DEVICE, device_id: deviceId }).success).toBe(true);
    },
  );

  it.each(["apc'", 'APC', 'a b', '../x', ''])('rejects the PDU profile %j that is not a slug', (profile) => {
    expect(targetDeviceSchema.safeParse({ ...DEVICE, pdu_profile: profile }).success).toBe(false);
  });

  it.each(['@{store:secret}', 'pre@{x', '${X}@{y}'])(
    'rejects the value %j that telegraf would expand as a secret reference',
    (value) => {
      expect(targetDeviceSchema.safeParse({ ...DEVICE, internal_name: value }).success).toBe(false);
      expect(targetDeviceSchema.safeParse({ ...DEVICE, snmp_community: value }).success).toBe(false);
      expect(
        targetDeviceSchema.safeParse({ ...DEVICE, snmp_v3: { ...DEVICE.snmp_v3, user: value } }).success,
      ).toBe(false);
      expect(snmpV3ParamsSchema.safeParse({ ...DEVICE.snmp_v3, user: value }).success).toBe(false);
    },
  );

  it.each(['${BRIDGE_CREDENTIALS_TOKEN}', 'pre$fix', 'pa$$word', '$'])(
    'accepts the value %j, which the renderer escapes',
    (value) => {
      expect(targetDeviceSchema.safeParse({ ...DEVICE, internal_name: value }).success).toBe(true);
      expect(targetDeviceSchema.safeParse({ ...DEVICE, snmp_community: value }).success).toBe(true);
      expect(
        targetDeviceSchema.safeParse({ ...DEVICE, snmp_v3: { ...DEVICE.snmp_v3, user: value } }).success,
      ).toBe(true);
    },
  );

  it('accepts a device name, community and user without secret references', () => {
    const device = { ...DEVICE, internal_name: 'rack-12/PDU {A}', snmp_community: 'p@ss{w}ord' };
    expect(targetDeviceSchema.safeParse(device).success).toBe(true);
  });

  it('detects the secret-store opener as the one marker without an escape', () => {
    expect(hasTelegrafSecretReference('a@{b}')).toBe(true);
    expect(hasTelegrafSecretReference('a$b')).toBe(false);
    expect(hasTelegrafSecretReference('a@b{c}')).toBe(false);
  });
});
