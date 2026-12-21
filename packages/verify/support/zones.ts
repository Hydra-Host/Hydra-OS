import type { Browser } from '@e2e-dev/web';
import type { App, Locator, Screen } from 'e2e';
import { connect } from 'node:net';
import { z } from 'zod';
import { type AuthApi, requestFailed } from './auth.js';
import { ownerApi, page, parseResponse } from './organizations.js';

export const SEED_ZONE = { id: '00000000-0000-0000-0000-111111111111', name: 'sim-zone' };
export const SEED_REGION = 'north-america';

const REDIS_HOST = process.env.VERIFY_REDIS_HOST ?? '127.0.0.1';
const REDIS_PORT = Number(process.env.VERIFY_REDIS_PORT ?? 6379);

const AddressBody = z.object({
  formattedAddress: z.string(),
  addressLineOne: z.string(),
  city: z.string(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
});
const ZoneBody = z.object({
  id: z.string(),
  name: z.string(),
  primaryAddress: AddressBody.nullable(),
  shippingAddress: AddressBody.nullable(),
  bridges: z.array(z.object({ id: z.string(), name: z.string() })),
});
const ZoneListBody = z.object({ id: z.string(), name: z.string() });
const CredentialBody = z.object({ username: z.string(), password: z.string() });
const CreatedZoneBody = z.object({ id: z.string(), name: z.string() });
const MintedTokenBody = z.object({ tokenId: z.string(), redisCredential: CredentialBody.optional() });
const ContactBody = z.object({ id: z.string(), name: z.string(), contactType: z.string().nullable() });
const TokenBody = z.object({ id: z.string(), status: z.string(), expiresAt: z.coerce.date() });
const RegionBody = z.object({ id: z.string(), slug: z.string(), name: z.string() });
const PrefixBody = z.object({ id: z.string() });
const DhcpConfigBody = z.record(z.string(), z.unknown());
const DnsConfigBody = z.object({ upstreamResolvers: z.array(z.string()) }).passthrough();
const DomainBody = z.object({ id: z.string(), name: z.string() });

const ZoneControllerBody = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string().nullable(),
  type: z.string().nullable(),
  online: z.boolean(),
  is_leader: z.boolean(),
  zone: z.object({ id: z.string(), name: z.string() }).nullable(),
  interfaces: z.array(z.object({ name: z.string(), mac_address: z.string().nullable() })),
});

export type ZoneController = z.infer<typeof ZoneControllerBody>;
export type Zone = z.infer<typeof ZoneBody>;
export type CreatedZone = z.infer<typeof CreatedZoneBody>;
export type ZoneContact = z.infer<typeof ContactBody>;
export type RegistrationToken = z.infer<typeof TokenBody>;
export type MintedToken = z.infer<typeof MintedTokenBody>;
export type ContactType = 'Main' | 'Technical';

export interface AddressInput {
  addressLineOne: string;
  city: string;
  stateOrProvince: string;
  postalCode: string;
  countryCode: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

export const AUSTIN: AddressInput = {
  addressLineOne: '500 Congress Ave',
  city: 'Austin',
  stateOrProvince: 'TX',
  postalCode: '78701',
  countryCode: 'US',
  latitude: 30.2672,
  longitude: -97.7431,
  timezone: 'America/Chicago',
};

export const DENVER: AddressInput = {
  addressLineOne: '1700 Lincoln St',
  city: 'Denver',
  stateOrProvince: 'CO',
  postalCode: '80203',
  countryCode: 'US',
  latitude: 39.7439,
  longitude: -104.9862,
  timezone: 'America/Denver',
};

export function freshZoneName(label: string): string {
  return `verify-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function contactInput(name: string, contactType: ContactType, isShippingContact = false) {
  return {
    name,
    title: 'Site Manager',
    email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`,
    phone: '+15125550123',
    contactType,
    isShippingContact,
  };
}

export async function createZone(
  api: AuthApi,
  label: string,
  contacts = [contactInput('Avery Main', 'Main', true)],
): Promise<CreatedZone> {
  const response = await api.request('POST', '/api/v1/zones', {
    name: freshZoneName(label),
    primaryAddress: AUSTIN,
    contacts,
  });
  return parseResponse(response, 201, CreatedZoneBody, 'zone creation');
}

export async function deleteZone(api: AuthApi, id: string): Promise<void> {
  const response = await api.request('DELETE', `/api/v1/zones/${id}`);
  if (response.status !== 204 && response.status !== 404) throw requestFailed('zone deletion', response);
}

export async function withZone(
  label: string,
  run: (zone: CreatedZone, owner: AuthApi) => Promise<void>,
  contacts?: ReturnType<typeof contactInput>[],
): Promise<void> {
  const owner = await ownerApi();
  const zone = await createZone(owner, label, contacts);
  try {
    await run(zone, owner);
  } finally {
    await deleteZone(owner, zone.id);
  }
}

export async function readZone(api: AuthApi, id: string): Promise<Zone> {
  return parseResponse(await api.request('GET', `/api/v1/zones/${id}`), 200, ZoneBody, 'reading the zone');
}

export async function zoneNames(api: AuthApi, query = ''): Promise<string[]> {
  const response = await api.request('GET', `/api/v1/zones?pageSize=100${query}`);
  return parseResponse(response, 200, page(ZoneListBody), 'listing zones').data.map((zone) => zone.name);
}

export async function zoneIdsInRegion(api: AuthApi, slug: string): Promise<string[]> {
  const region = await regionBySlug(api, slug);
  const response = await api.request('GET', `/api/v1/zones?pageSize=100&regionId=${region.id}`);
  return parseResponse(response, 200, page(ZoneListBody), 'listing the region zones').data.map((zone) => zone.id);
}

export async function regionBySlug(api: AuthApi, slug: string): Promise<{ id: string; name: string }> {
  const regions = parseResponse(
    await api.request('GET', '/api/v1/regions?pageSize=100'),
    200,
    page(RegionBody),
    'listing regions',
  ).data;
  const region = regions.find((candidate) => candidate.slug === slug);
  if (!region) throw new Error(`no ${slug} region; found ${regions.map((r) => r.slug).join(', ')}`);
  return region;
}

export async function zctrls(api: AuthApi): Promise<ZoneController[]> {
  return parseResponse(
    await api.request('GET', '/api/v1/zctrls?pageSize=100'),
    200,
    page(ZoneControllerBody),
    'listing zone controllers',
  ).data;
}

export async function zoneContacts(api: AuthApi, zoneId: string): Promise<ZoneContact[]> {
  const response = await api.request('GET', `/api/v1/zones/${zoneId}/contacts?pageSize=100`);
  return parseResponse(response, 200, page(ContactBody), 'listing zone contacts').data;
}

export async function registrationTokens(api: AuthApi, zoneId: string): Promise<RegistrationToken[]> {
  const response = await api.request('GET', `/api/v1/zones/${zoneId}/registration-tokens`);
  return parseResponse(response, 200, z.array(TokenBody), 'listing registration tokens');
}

export async function mintRegistrationToken(api: AuthApi, zoneId: string): Promise<MintedToken> {
  const response = await api.request('POST', `/api/v1/zones/${zoneId}/registration-tokens`, {});
  return parseResponse(response, 201, MintedTokenBody, 'minting a registration token');
}

export async function dnsResolvers(api: AuthApi, zoneId: string): Promise<string[]> {
  const response = await api.request('GET', `/api/v1/zones/${zoneId}/dns/config`);
  return parseResponse(response, 200, DnsConfigBody, 'reading the zone dns config').upstreamResolvers;
}

export async function createDomain(api: AuthApi, zoneId: string, name: string): Promise<void> {
  const response = await api.request('POST', `/api/v1/zones/${zoneId}/dns/domains`, { name, type: 'FORWARD' });
  parseResponse(response, 201, DomainBody, 'dns domain creation');
}

export async function createZonePrefix(api: AuthApi, zoneId: string): Promise<string> {
  const octet = () => Math.floor(Math.random() * 250) + 1;
  const response = await api.request('POST', '/api/v1/ipam/prefixes', {
    prefix: `10.${octet()}.${octet()}.0/24`,
    zoneId,
  });
  return parseResponse(response, 201, PrefixBody, 'zone prefix creation').id;
}

export async function setDhcpMode(api: AuthApi, prefixId: string, dhcpMode: 'AUTHORITATIVE' | 'OFF'): Promise<void> {
  const path = `/api/v1/ipam/prefixes/${prefixId}/dhcp/config`;
  const config = parseResponse(await api.request('GET', path), 200, DhcpConfigBody, 'reading the prefix dhcp config');
  const response = await api.request('PUT', path, { ...config, dhcpMode });
  if (response.status !== 200) throw requestFailed('setting the prefix dhcp mode', response);
}

export async function deletePrefix(api: AuthApi, prefixId: string): Promise<void> {
  const response = await api.request('DELETE', `/api/v1/ipam/prefixes/${prefixId}`);
  if (response.status !== 204 && response.status !== 200 && response.status !== 404) {
    throw requestFailed('prefix deletion', response);
  }
}

export function redisAuthenticates(username: string, password: string): Promise<boolean> {
  const command = ['AUTH', username, password].map((part) => `$${Buffer.byteLength(part)}\r\n${part}\r\n`);
  return new Promise((resolve, reject) => {
    const socket = connect(REDIS_PORT, REDIS_HOST, () => socket.write(`*3\r\n${command.join('')}`));
    socket.setTimeout(5_000, () => socket.destroy(new Error('redis did not answer AUTH')));
    socket.once('data', (reply) => {
      socket.end();
      resolve(reply.toString().startsWith('+OK'));
    });
    socket.once('error', reject);
  });
}

export async function fillAddress(screen: Screen, scope: Locator | Screen, address: AddressInput): Promise<void> {
  await scope.getByLabel('Address Line 1').first().fill(address.addressLineOne);
  await scope.getByLabel('City').first().fill(address.city);
  await scope.getByLabel('State / Province').first().fill(address.stateOrProvince);
  await scope.getByLabel('ZIP / Postal Code').first().fill(address.postalCode);
  await scope.getByLabel('Latitude').first().fill(String(address.latitude));
  await scope.getByLabel('Longitude').first().fill(String(address.longitude));
  await scope.getByRole('combobox', 'Country').first().tap();
  await screen.getByRole('option', 'United States').tap();
}

export async function fillContact(scope: Locator | Screen, name: string): Promise<void> {
  const contact = contactInput(name, 'Main');
  await scope.getByLabel('Full Name').fill(contact.name);
  await scope.getByLabel('Title').fill(contact.title);
  await scope.getByLabel('Email').fill(contact.email);
  await scope.getByLabel('Phone').fill('5125550123');
}

export async function submitNewZone(app: App, screen: Screen, name: string): Promise<void> {
  await app.open('/dcim/zones/create');
  await screen.getByLabel('Zone Name').fill(name);
  await fillAddress(screen, screen, AUSTIN);
  await fillContact(screen, 'Avery Main');
  await screen.getByRole('button', 'Create Zone').tap();
}

export async function shownCredential(browser: Browser): Promise<{ username: string; password: string }> {
  const values = await browser.evaluate(() =>
    [...document.querySelectorAll('[role="dialog"] pre')].map((element) => element.textContent?.trim() ?? ''),
  );
  return CredentialBody.parse({ username: values[0], password: values[1] });
}

export async function zoneIdNamed(api: AuthApi, name: string): Promise<string> {
  const response = await api.request('GET', `/api/v1/zones?pageSize=100&search=${encodeURIComponent(name)}`);
  const zone = parseResponse(response, 200, page(ZoneListBody), 'finding the zone').data.find((z) => z.name === name);
  if (!zone) throw new Error(`no zone named ${name}`);
  return zone.id;
}

export function zoneRow(screen: Screen, name: string): Locator {
  return screen.getByRole('row').filter({ hasText: name });
}
