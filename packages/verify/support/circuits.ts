import type { Screen } from 'e2e';
import { expect } from 'e2e';
import { z } from 'zod';
import { type AuthApi, createUser, OWNER_EMAIL, OWNER_PASSWORD, requestFailed, signInApi } from './auth.js';
import { page, parseResponse, setActiveOrganization } from './organizations.js';
import { findMember, inviteMember, systemRole, type SystemRoleSlug, type Teammate } from './team.js';

export const SEEDED = {
  provider: 'Sim Transit Co',
  network: 'Sim Transit Backbone',
  type: 'Internet Transit',
  circuit: 'SIM-XC-001',
  zone: 'sim-zone',
  device: 'sim-tor-1',
};

const SEEDED_ORGS = {
  operator: { id: '00000000-0000-0000-0000-000000000000', ownerEmail: OWNER_EMAIL },
  supplier: { id: '00000000-0000-0000-0000-000000000002', ownerEmail: 'supply@hydraos.local' },
};

const NamedBody = z.object({ id: z.string(), name: z.string() });
const CableRef = z.object({ id: z.string() }).nullable();
const TerminationBody = z.object({
  id: z.string(),
  termSide: z.enum(['A', 'Z']),
  zoneId: z.string().nullable(),
  providerNetworkId: z.string().nullable(),
  xconnectId: z.string().nullable(),
  cable: CableRef,
});
const CircuitBody = z.object({
  id: z.string(),
  cid: z.string(),
  description: z.string().nullable(),
  terminations: z.array(TerminationBody),
});

export type Termination = z.infer<typeof TerminationBody>;
export type Circuit = z.infer<typeof CircuitBody>;
export type SeededOrg = keyof typeof SEEDED_ORGS;

export interface Catalog {
  providerId: string;
  networkId: string;
  typeId: string;
}

export interface Site {
  zoneId: string;
  deviceId: string;
}

export function freshName(label: string): string {
  return `Verify ${label} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function slugOf(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '-');
}

export function freshCid(label: string): string {
  return `VERIFY-${label.toUpperCase()}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
}

export async function withOrgMember(
  org: SeededOrg,
  role: SystemRoleSlug,
  run: (member: Teammate) => Promise<void>,
): Promise<void> {
  const { id, ownerEmail } = SEEDED_ORGS[org];
  const signedIn = await signInApi({ email: ownerEmail, password: OWNER_PASSWORD });
  if (signedIn.status !== 200) throw requestFailed(`signing in ${ownerEmail}`, signedIn);
  const owner = signedIn.api;
  await setActiveOrganization(owner, id);
  const member = await createUser();
  const invitationId = await inviteMember(owner, member.user.email, (await systemRole(owner, role)).id);
  const accepted = await member.api.request('POST', `/api/v1/users/invitations/${invitationId}/accept`, {});
  if (accepted.status !== 200) throw requestFailed('accepting the invitation', accepted);
  await setActiveOrganization(member.api, id);
  const leave = async (): Promise<void> => {
    const membership = await findMember(owner, member.user.email);
    const removed = await owner.request('DELETE', `/api/v1/organizations/memberships/${membership.id}`);
    if (removed.status !== 200) throw requestFailed('removing the membership', removed);
  };
  await withCleanup(() => run(member), leave);
}

export async function catalog(api: AuthApi): Promise<Catalog> {
  return {
    providerId: await named(api, '/api/v1/circuits/providers', SEEDED.provider),
    networkId: await named(api, '/api/v1/circuits/provider-networks', SEEDED.network),
    typeId: await named(api, '/api/v1/circuits/circuit-types', SEEDED.type),
  };
}

export async function site(api: AuthApi): Promise<Site> {
  const response = await api.request('GET', '/api/v1/dcim/interfaces?pageSize=100');
  const ports = parseResponse(response, 200, page(z.object({ device: NamedBody })), 'listing interfaces').data;
  const device = ports.find((port) => port.device.name === SEEDED.device)?.device;
  if (!device) throw new Error(`the seed has no device ${SEEDED.device} with interfaces`);
  return { zoneId: await named(api, '/api/v1/zones', SEEDED.zone), deviceId: device.id };
}

export async function getCircuit(api: AuthApi, id: string): Promise<Circuit> {
  return parseResponse(
    await api.request('GET', `/api/v1/circuits/circuits/${id}`),
    200,
    CircuitBody,
    'reading a circuit',
  );
}

export function side(circuit: Circuit, termSide: 'A' | 'Z'): Termination {
  const termination = circuit.terminations.find((candidate) => candidate.termSide === termSide);
  if (!termination) throw new Error(`${circuit.cid} has no ${termSide} side`);
  return termination;
}

export async function addTermination(
  api: AuthApi,
  circuitId: string,
  body: { termSide: 'A' | 'Z'; zoneId?: string; providerNetworkId?: string },
): Promise<Termination> {
  const response = await api.request('POST', `/api/v1/circuits/circuits/${circuitId}/terminations`, body);
  return parseResponse(response, 201, TerminationBody, `adding side ${body.termSide}`);
}

export async function withCircuit(
  api: AuthApi,
  label: string,
  run: (circuit: Circuit, ids: Catalog & Site) => Promise<void>,
  circuitTypeId?: string,
): Promise<void> {
  const ids = { ...(await catalog(api)), ...(await site(api)) };
  const created = parseResponse(
    await api.request('POST', '/api/v1/circuits/circuits', {
      cid: freshCid(label),
      providerId: ids.providerId,
      circuitTypeId: circuitTypeId ?? ids.typeId,
    }),
    201,
    CircuitBody,
    'creating a circuit',
  );
  await withCleanup(
    () => run(created, ids),
    () => removeCircuit(api, created.id),
  );
}

export async function withCatalogRecord(
  api: AuthApi,
  path: string,
  body: Record<string, unknown>,
  run: (id: string) => Promise<void>,
): Promise<void> {
  const created = parseResponse(
    await api.request('POST', path, body),
    201,
    z.object({ id: z.string() }),
    `creating ${path}`,
  );
  await withCleanup(
    () => run(created.id),
    async () => {
      const removed = await api.request('DELETE', `${path}/${created.id}`, {});
      if (removed.status !== 204 && removed.status !== 404) throw requestFailed(`cleanup of ${path}`, removed);
    },
  );
}

export async function withInterface(
  api: AuthApi,
  deviceId: string,
  run: (iface: { id: string; name: string }) => Promise<void>,
): Promise<void> {
  const name = `vxc${Date.now().toString(36).slice(-6)}${Math.random().toString(36).slice(2, 5)}`;
  const created = parseResponse(
    await api.request('POST', '/api/v1/dcim/interfaces', { name, deviceId, type: 'ETHERNET_1G' }),
    201,
    NamedBody,
    'creating an interface',
  );
  await withCleanup(
    () => run(created),
    async () => {
      const current = await api.request('GET', `/api/v1/dcim/interfaces/${created.id}`);
      const cable = parseResponse(current, 200, z.object({ cable: CableRef }), 'reading the interface').cable;
      if (cable) await unplug(api, cable.id);
      const removed = await api.request('DELETE', `/api/v1/dcim/interfaces/${created.id}`, {});
      if (removed.status !== 204 && removed.status !== 404) throw requestFailed('interface cleanup', removed);
    },
  );
}

export async function removeNamed(api: AuthApi, path: string, name: string): Promise<void> {
  const response = await api.request('GET', `${path}?search=${encodeURIComponent(name)}&pageSize=100`);
  const leftovers = parseResponse(response, 200, page(NamedBody), `listing ${path}`).data.filter(
    (record) => record.name === name,
  );
  for (const record of leftovers) {
    const removed = await api.request('DELETE', `${path}/${record.id}`, {});
    if (removed.status !== 204 && removed.status !== 404) throw requestFailed(`cleanup of ${record.name}`, removed);
  }
}

export async function removeCircuitNamed(api: AuthApi, cid: string): Promise<void> {
  const response = await api.request('GET', `/api/v1/circuits/circuits?search=${encodeURIComponent(cid)}`);
  const leftovers = parseResponse(response, 200, page(CircuitBody), 'listing circuits').data;
  for (const circuit of leftovers.filter((candidate) => candidate.cid === cid)) await removeCircuit(api, circuit.id);
}

export async function pickOption(screen: Screen, label: string, search: string): Promise<void> {
  await screen.getByRole('combobox', label).tap();
  const popover = screen.getByRole('dialog').last();
  await popover.getByRole('combobox').fill(search);
  await popover.getByRole('option', new RegExp(`^${search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( ·|$)`)).tap();
  await expect(screen.getByRole('combobox', label)).toContainText(search);
}

async function removeCircuit(api: AuthApi, id: string): Promise<void> {
  const current = await api.request('GET', `/api/v1/circuits/circuits/${id}`);
  if (current.status === 404) return;
  const circuit = parseResponse(current, 200, CircuitBody, 'reading a circuit for cleanup');
  for (const termination of circuit.terminations) {
    if (termination.cable) await unplug(api, termination.cable.id);
  }
  const removed = await api.request('DELETE', `/api/v1/circuits/circuits/${id}`, {});
  if (removed.status !== 204 && removed.status !== 404) throw requestFailed('circuit cleanup', removed);
}

async function unplug(api: AuthApi, cableId: string): Promise<void> {
  const unplugged = await api.request('DELETE', `/api/v1/dcim/cables/${cableId}`, {});
  if (unplugged.status !== 204 && unplugged.status !== 404) throw requestFailed('cable cleanup', unplugged);
}

async function named(api: AuthApi, path: string, name: string): Promise<string> {
  const response = await api.request('GET', `${path}?search=${encodeURIComponent(name)}&pageSize=100`);
  const found = parseResponse(response, 200, page(NamedBody), `finding ${name}`).data.find(
    (record) => record.name === name,
  );
  if (!found) throw new Error(`the seed has no ${name} at ${path}`);
  return found.id;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withCleanup(run: () => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (testFailure) {
    try {
      await cleanup();
    } catch (cleanupFailure) {
      throw new AggregateError(
        [testFailure, cleanupFailure],
        `the test failed (${errorText(testFailure)}) and the cleanup failed too (${errorText(cleanupFailure)})`,
      );
    }
    throw testFailure;
  }
  await cleanup();
}
