import { z } from 'zod';
import { operations as agent } from './agent.js';
import { operations as benchmark } from './benchmark.js';
import { operations as collection } from './collection.js';
import { operations as consoleOps } from './console.js';
import { operations as deploy } from './deploy.js';
import { operations as diagnostic } from './diagnostic.js';
import { operations as setup } from './setup.js';
import { operations as stack } from './stack.js';
import { operations as storage } from './storage.js';
import { operations as system } from './system.js';
import { operations as test } from './test.js';

function prefix<N extends string, T extends Record<string, unknown>>(ns: N, ops: T) {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  return Object.fromEntries(Object.entries(ops).map(([k, v]) => [`${ns}.${k}`, v])) as {
    [K in keyof T as `${N}.${string & K}`]: T[K];
  };
}

export const deviceCatalog = {
  ...prefix('agent', agent),
  ...prefix('system', system),
  ...prefix('collection', collection),
  ...prefix('storage', storage),
  ...prefix('deploy', deploy),
  ...prefix('benchmark', benchmark),
  ...prefix('test', test),
  ...prefix('diagnostic', diagnostic),
  ...prefix('stack', stack),
} as const;

export const setupCatalog = prefix('setup', setup);

// Zone controller host interactive sessions, kept apart from setupCatalog: setup.* is the idempotent
// bootstrap set an agent must fully register, console.* is session lifecycle.
export const consoleCatalog = prefix('console', consoleOps);

export const operations = { ...deviceCatalog, ...setupCatalog, ...consoleCatalog } as const;

export type OperationName = keyof typeof operations;

export type DeviceOperationName = keyof typeof deviceCatalog;

export type ConsoleOperationName = keyof typeof consoleCatalog;

// Hub dispatchers name the shell profile; re-exported so they need not reach into console.js.
export { ConsoleProfile } from './console.js';

export type OperationInput<N extends OperationName> = z.infer<(typeof operations)[N]['input']>;

export type OperationOutput<N extends OperationName> = z.infer<(typeof operations)[N]['output']>;

// Server-side dispatchers name rotation kinds; re-exported so they need not reach into setup.js.
export { NON_KEYPAIR_SECRET_KINDS, SetupSecretKind } from './setup.js';

// Docker capability contract between the hub's services jobs and the host nomad.hcl render.
export { DOCKER_CAP_CHOWN_META_KEY, NOMAD_DOCKER_ALLOWED_CAPS } from './setup.js';

// Bootstrap payload building blocks shared by the hub dispatcher and the agent handler.
export { BootstrapCaCertificate, BootstrapElasticAgent, SSH_PUBLIC_KEY_LINE, ZCTRL_HOSTNAME_PATTERN } from './setup.js';

// Two-stage network-config vocabulary shared by the hub (watchdog, UI) and the agent handler.
export {
  INTERFACE_NAME_PATTERN,
  NETPLAN_TRIAL_KINDS,
  NetplanFileDigest,
  NetplanFilePair,
  NetplanTrialState,
  NETWORK_CONFIG_STEP_NAMES,
  NETWORK_CONFIG_TRIAL_TIMEOUT_DEFAULT_S,
  NETWORK_TRIAL_IN_FLIGHT_ERROR_CODE,
  NetworkConfigStepStatus,
  NetworkTrialInFlightDetails,
  type NetplanTrialKind,
  type NetworkConfigStepName,
} from './setup.js';

// Firewall ruleset vocabulary shared by the hub (plan builder, UI) and the agent handler.
export {
  canonicalFirewallRulesetJson,
  FIREWALL_BUSY_CODES,
  FIREWALL_COMMENT_MAX_LENGTH,
  FIREWALL_COMMENT_PATTERN,
  FIREWALL_MAX_NAT_RULES,
  FIREWALL_MAX_PORTS_PER_RULE,
  FIREWALL_MAX_RULES,
  FIREWALL_REFUSED_CODES,
  FIREWALL_STEP_NAMES,
  FIREWALL_TRIAL_TIMEOUT_DEFAULT_S,
  FirewallAction,
  FirewallDefaultAction,
  FirewallForwarding,
  FirewallInterfaceName,
  FirewallNatMasquerade,
  FirewallPortRange,
  FirewallProtocol,
  FirewallRule,
  FirewallStepStatus,
  type FirewallBusyCode,
  type FirewallRefusedCode,
  type FirewallStepName,
} from './setup.js';

export function getOperation(name: string) {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  return (operations as Record<string, { input: z.ZodType; output: z.ZodType }>)[name];
}
