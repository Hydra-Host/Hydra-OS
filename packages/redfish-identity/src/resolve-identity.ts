import { BMC_STACK_IDS, extractNestedValue, type BmcStackId } from '@repo/utils';

import { oemKeys, type ChassisIdentity, type IdentityDocuments } from './identity-documents';
import type { IdentityRule, PlatformGenerationRead } from './identity-rule.types';
import type {
  CpuVendor,
  IdentityRawFields,
  IdentityWarning,
  PlatformGeneration,
  RedfishIdentity,
} from './redfish-identity.types';

export const IDENTITY_RESOLVER_VERSION = 1;

export type IdentityRuleLookup = (stack: BmcStackId) => IdentityRule;

export type StackMatch = {
  readonly stack: BmcStackId;
  readonly via: readonly string[];
  readonly controllerGeneration: string | null;
};

export type StackDecision =
  | { readonly kind: 'resolved'; readonly match: StackMatch }
  | { readonly kind: 'unresolved'; readonly warning: IdentityWarning };

export type IdentityResolutionInput = {
  readonly documents: IdentityDocuments;
  readonly chassis: ChassisIdentity | null;
  readonly readFailure: IdentityWarning | null;
  readonly rules: IdentityRuleLookup;
  readonly isPlaceholder: (value: string) => boolean;
};

type RuleEvaluation =
  | { readonly kind: 'match'; readonly match: StackMatch }
  | { readonly kind: 'familyOnly' }
  | { readonly kind: 'none' };

const CPU_VENDOR_PATTERNS: readonly { readonly vendor: CpuVendor; readonly pattern: RegExp }[] = [
  { vendor: 'intel', pattern: /\bintel\b|\bxeon\b/i },
  { vendor: 'amd', pattern: /\bamd\b|\bepyc\b/i },
  { vendor: 'arm', pattern: /\bampere\b|\baltra\b/i },
];

const NO_PLATFORM_GENERATION: PlatformGeneration = { value: 'unknown', source: 'none', raw: null };

function evaluateRule(stack: BmcStackId, rule: IdentityRule, documents: IdentityDocuments): RuleEvaluation {
  const via = rule.requires.map((signal) => signal(documents)).filter((label): label is string => label !== null);
  if (via.length !== rule.requires.length) return { kind: 'none' };
  if ((rule.excludes ?? []).some((signal) => signal(documents) !== null)) return { kind: 'none' };
  if (rule.controllerGeneration === undefined) {
    return { kind: 'match', match: { stack, via, controllerGeneration: null } };
  }
  const generation = rule.controllerGeneration.signal(documents);
  if (generation === null) return { kind: 'familyOnly' };
  return {
    kind: 'match',
    match: { stack, via: [...via, generation], controllerGeneration: rule.controllerGeneration.name },
  };
}

export function decideStack(documents: IdentityDocuments, rules: IdentityRuleLookup): StackDecision {
  const matches: StackMatch[] = [];
  const families: BmcStackId[] = [];
  for (const stack of BMC_STACK_IDS) {
    const evaluation = evaluateRule(stack, rules(stack), documents);
    if (evaluation.kind === 'match') matches.push(evaluation.match);
    if (evaluation.kind === 'familyOnly') families.push(stack);
  }
  const [only] = matches;
  if (only !== undefined && matches.length === 1) return { kind: 'resolved', match: only };
  if (matches.length > 1) {
    return { kind: 'unresolved', warning: { code: 'rulesOverlap', stacks: matches.map((match) => match.stack) } };
  }
  if (families.length > 0) return { kind: 'unresolved', warning: { code: 'controllerGenerationUnknown', families } };
  return { kind: 'unresolved', warning: { code: 'noRuleMatched' } };
}

export function identityReadBudget(rule: IdentityRule): 4 | 5 {
  return rule.platformGeneration?.read === 'chassis' ? 5 : 4;
}

function cpuVendorOf(model: string | null): CpuVendor | null {
  if (model === null) return null;
  return CPU_VENDOR_PATTERNS.find(({ pattern }) => pattern.test(model))?.vendor ?? null;
}

function makeOf(manufacturer: string | null, isPlaceholder: (value: string) => boolean): string | null {
  return manufacturer === null || isPlaceholder(manufacturer) ? null : manufacturer.trim();
}

function platformGenerationOf(
  read: PlatformGenerationRead | undefined,
  documents: IdentityDocuments,
  chassis: ChassisIdentity | null,
): PlatformGeneration {
  if (read === undefined) return NO_PLATFORM_GENERATION;
  const sources = { manager: documents.manager, system: documents.system, chassis };
  const value = extractNestedValue(sources[read.read], read.path, '.');
  const raw = typeof value === 'string' ? value : null;
  const generation = raw === null ? undefined : read.pattern.exec(raw.trim())?.[1];
  return { value: generation ?? 'unknown', source: read.read, raw };
}

function oemFlavorOf(rule: IdentityRule, oem: Record<string, unknown> | null): string | null {
  const ignored = rule.oemFlavor?.ignoreKeys;
  if (ignored === undefined) return null;
  return oemKeys(oem).find((key) => !ignored.includes(key)) ?? null;
}

function rawFieldsOf(documents: IdentityDocuments, chassis: ChassisIdentity | null): IdentityRawFields {
  const { serviceRoot, system, manager } = documents;
  return {
    serviceRootVendor: serviceRoot.Vendor,
    serviceRootProduct: serviceRoot.Product,
    redfishVersion: serviceRoot.RedfishVersion,
    serviceRootOemKeys: oemKeys(serviceRoot.Oem),
    systemManufacturer: system.Manufacturer,
    systemModel: system.Model,
    systemSubModel: system.SubModel,
    chassisModel: chassis?.Model ?? null,
    managerModel: manager.Model,
    managerOemKeys: oemKeys(manager.Oem),
    bmcFirmwareVersion: manager.FirmwareVersion,
    biosVersion: system.BiosVersion,
  };
}

export function resolveRedfishIdentity(input: IdentityResolutionInput): RedfishIdentity {
  const { documents, chassis, readFailure, rules, isPlaceholder } = input;
  const decision: StackDecision =
    readFailure === null ? decideStack(documents, rules) : { kind: 'unresolved', warning: readFailure };
  const common = {
    resolverVersion: IDENTITY_RESOLVER_VERSION,
    cpuVendor: cpuVendorOf(documents.system.ProcessorSummary?.Model ?? null),
    make: makeOf(documents.system.Manufacturer, isPlaceholder),
    systemUuid: documents.system.UUID,
    raw: rawFieldsOf(documents, chassis),
  };
  if (decision.kind === 'unresolved') {
    return {
      ...common,
      resolvedStack: 'unknown',
      ruleVia: [],
      controllerGeneration: null,
      platformGeneration: NO_PLATFORM_GENERATION,
      oemFlavor: null,
      warning: decision.warning,
    };
  }
  const rule = rules(decision.match.stack);
  return {
    ...common,
    resolvedStack: decision.match.stack,
    ruleVia: decision.match.via,
    controllerGeneration: decision.match.controllerGeneration,
    platformGeneration: platformGenerationOf(rule.platformGeneration, documents, chassis),
    oemFlavor: oemFlavorOf(rule, documents.serviceRoot.Oem),
    warning: null,
  };
}
