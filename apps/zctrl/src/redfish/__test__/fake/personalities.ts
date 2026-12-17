import { CORPUS_EXPECTATIONS } from '../corpus/expectations.js';
import { corpusStack, sampleKey } from '../corpus/stacks.js';
import { Transcript } from '../corpus/transcript.js';
import {
  loadSupermicroTeeFixture,
  SUPERMICRO_BIOS_PATH,
  SUPERMICRO_REGISTRY_URI,
  SUPERMICRO_RESET_PATH,
  SUPERMICRO_SD_PATH,
  SUPERMICRO_X14_FIXTURE,
} from '../supermicro-tee.testutil.js';
import type { FakeEndpoints } from './fake-redfish-bmc.js';

export type FakeProvenance = 'hardwareTranscript' | 'vendorDoc' | 'assumed';

export interface Tagged<T> {
  readonly value: T;
  readonly provenance: FakeProvenance;
  readonly ref: string;
}

export type SettingsSemantics =
  | 'fullEcho'
  | 'delta'
  | 'emptyUntilWrite'
  | 'noSettingsObject'
  | 'settingsWithoutObject'
  | 'licenseGated'
  | 'biosAbsent';

export type PatchReply = 'extendedInfoSuccess' | 'bare' | 'readOnlyDependent' | 'retryResolution';

export type ApplyOnReset = 'immediate' | 'jobOnly';

export interface EtagPolicy {
  readonly requireIfMatch: boolean;
}

export interface ResetModel {
  readonly lastResetTime: 'advance' | 'absent';
}

export interface DellLifecycleJobModel {
  readonly kind: 'dellLifecycle';
  readonly jobsCollection: Tagged<string>;
  readonly lcStatusAction: Tagged<string>;
  readonly pollsToComplete: number;
}

export type JobModel = { readonly kind: 'none' } | DellLifecycleJobModel;

export interface FakePersonality {
  readonly settingsSemantics: Tagged<SettingsSemantics>;
  readonly nestedSections: Tagged<boolean>;
  readonly applyOnReset: Tagged<ApplyOnReset>;
  readonly etagPolicy: Tagged<EtagPolicy>;
  readonly jobModel: Tagged<JobModel>;
  readonly resetModel: Tagged<ResetModel>;
  readonly taskModel: Tagged<'none'>;
  readonly postProgress: Tagged<'none'>;
  readonly patchReply: Tagged<PatchReply>;
}

export function tagged<T>(value: T, provenance: FakeProvenance, ref: string): Tagged<T> {
  return { value, provenance, ref };
}

export const DELL_JOBS: DellLifecycleJobModel = {
  kind: 'dellLifecycle',
  jobsCollection: tagged(
    '/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/Jobs',
    'hardwareTranscript',
    'dell/idrac9 fixtures: the Manager links Oem/Dell/Jobs (expectations.ts:236, :262, :288)',
  ),
  lcStatusAction: tagged(
    '/redfish/v1/Dell/Managers/iDRAC.Embedded.1/DellLCService/Actions/DellLCService.GetRemoteServicesAPIStatus',
    'vendorDoc',
    'the iDRAC9 LC status action the Dell profile sets (dell/index.ts:73-74)',
  ),
  pollsToComplete: 3,
};

interface CorpusFacts {
  readonly settingsSemantics: SettingsSemantics;
  readonly settingsFact: string;
  readonly nestedSections?: boolean;
  readonly dellJobs?: boolean;
  readonly requireIfMatch?: boolean;
  readonly lastResetTime: 'advance' | 'absent';
}

const SHARED = {
  taskModel: tagged<'none'>('none', 'assumed', 'the DMTF task model is not built yet'),
  postProgress: tagged<'none'>('none', 'assumed', 'POST progress is not built yet'),
  noJobs: tagged<JobModel>({ kind: 'none' }, 'assumed', 'no job service sits in this BIOS write path'),
  resetApplies: tagged<ApplyOnReset>('immediate', 'assumed', 'a host reset applies every pending attribute'),
  ifMatchWhenSent: tagged<EtagPolicy>({ requireIfMatch: false }, 'assumed', 'If-Match is checked only when a request sends it'),
};

function corpusPersonality(sample: string, facts: CorpusFacts): FakePersonality {
  const fixture = corpusStack(sample).fixture;
  const nested = facts.nestedSections === true;
  return {
    settingsSemantics: tagged(facts.settingsSemantics, 'hardwareTranscript', `${fixture}: ${facts.settingsFact}`),
    nestedSections: tagged(
      nested,
      'hardwareTranscript',
      `${fixture}: ${nested ? 'BIOS Attributes nest per setup section' : 'BIOS Attributes are flat'}`,
    ),
    applyOnReset:
      facts.dellJobs === true
        ? tagged<ApplyOnReset>(
            'jobOnly',
            'vendorDoc',
            'iDRAC applies pending BIOS attributes through a BIOSConfiguration job (dell/lib.ts:45-51)',
          )
        : SHARED.resetApplies,
    etagPolicy:
      facts.requireIfMatch === true
        ? tagged<EtagPolicy>(
            { requireIfMatch: true },
            'assumed',
            `${fixture}: bodies carry no @odata.etag while the profile sends If-Match (aivres/index.ts:26)`,
          )
        : SHARED.ifMatchWhenSent,
    jobModel:
      facts.dellJobs === true
        ? tagged<JobModel>(DELL_JOBS, 'vendorDoc', 'Dell BIOSConfiguration job lifecycle (dell/lib.ts:45-162)')
        : SHARED.noJobs,
    resetModel: tagged<ResetModel>(
      { lastResetTime: facts.lastResetTime },
      'hardwareTranscript',
      `${fixture}: ${facts.lastResetTime === 'advance' ? 'the System carries LastResetTime' : 'the System carries no LastResetTime'}`,
    ),
    taskModel: SHARED.taskModel,
    postProgress: SHARED.postProgress,
    patchReply: tagged<PatchReply>('extendedInfoSuccess', 'assumed', 'the GET-only corpus holds no PATCH reply'),
  };
}

const EMPTY_SETTINGS = '/Bios/Settings holds an empty Attributes object';
const SD_WITHOUT_ATTRIBUTES = '/Bios/SD has no Attributes key';
const PENDING_ECHO = '/Bios/Pending echoes every live attribute';

const CORPUS_FACTS: readonly (readonly [string, CorpusFacts])[] = [
  ['aivres/ast2600/kr6288-x2-a0-r0-00', { settingsSemantics: 'emptyUntilWrite', settingsFact: EMPTY_SETTINGS, nestedSections: true, requireIfMatch: true, lastResetTime: 'absent' }],
  ['aivres/openbmc/kr9288x3', { settingsSemantics: 'emptyUntilWrite', settingsFact: EMPTY_SETTINGS, nestedSections: true, requireIfMatch: true, lastResetTime: 'advance' }],
  ['ami/bmc/38810600', { settingsSemantics: 'noSettingsObject', settingsFact: 'the Bios carries no @Redfish.Settings', lastResetTime: 'absent' }],
  ['ami/bmc/41062141930', { settingsSemantics: 'noSettingsObject', settingsFact: 'the Bios carries no @Redfish.Settings', lastResetTime: 'absent' }],
  ['ami/bmc/514222860', { settingsSemantics: 'settingsWithoutObject', settingsFact: '@Redfish.Settings carries ETag and Messages but no SettingsObject', lastResetTime: 'absent' }],
  ['ami/openbmc/intel', { settingsSemantics: 'emptyUntilWrite', settingsFact: EMPTY_SETTINGS, nestedSections: true, requireIfMatch: true, lastResetTime: 'advance' }],
  ['cisco/cbmc/cai-845a-m8', { settingsSemantics: 'emptyUntilWrite', settingsFact: EMPTY_SETTINGS, lastResetTime: 'advance' }],
  ['dell/idrac9/r760xa', { settingsSemantics: 'delta', settingsFact: '/Bios/Settings holds the one changed attribute', dellJobs: true, lastResetTime: 'advance' }],
  ['dell/idrac9/r7615', { settingsSemantics: 'delta', settingsFact: EMPTY_SETTINGS, dellJobs: true, lastResetTime: 'advance' }],
  ['dell/idrac9/xe9680', { settingsSemantics: 'delta', settingsFact: EMPTY_SETTINGS, dellJobs: true, lastResetTime: 'advance' }],
  ['hp/ilo4/dl360', { settingsSemantics: 'fullEcho', settingsFact: 'the /rest settings document echoes every live attribute', lastResetTime: 'absent' }],
  ['lenovo/xcc3/sr675', { settingsSemantics: 'fullEcho', settingsFact: PENDING_ECHO, lastResetTime: 'absent' }],
  ['lenovo/xcc3/sr680a', { settingsSemantics: 'fullEcho', settingsFact: PENDING_ECHO, lastResetTime: 'absent' }],
  ['lenovo/xcc3/sr780a', { settingsSemantics: 'fullEcho', settingsFact: PENDING_ECHO, lastResetTime: 'absent' }],
  ['supermicro/aspeed/superserver', { settingsSemantics: 'biosAbsent', settingsFact: 'the System links no Bios resource', lastResetTime: 'absent' }],
  ['supermicro/aspeed/sys-2029tp-hc1r', { settingsSemantics: 'emptyUntilWrite', settingsFact: SD_WITHOUT_ATTRIBUTES, lastResetTime: 'absent' }],
  ['supermicro/aspeed/sys-4029gp-trt2', { settingsSemantics: 'licenseGated', settingsFact: 'the Bios read returns a top-level error body', lastResetTime: 'absent' }],
  ['supermicro/aspeed/sys-421ge-nbrt', { settingsSemantics: 'emptyUntilWrite', settingsFact: SD_WITHOUT_ATTRIBUTES, lastResetTime: 'absent' }],
  ['supermicro/aspeed/sys-821ge-tnhr', { settingsSemantics: 'emptyUntilWrite', settingsFact: SD_WITHOUT_ATTRIBUTES, lastResetTime: 'absent' }],
  ['supermicro/openbmc/r12spd', { settingsSemantics: 'noSettingsObject', settingsFact: 'the Bios has no Attributes, registry or settings object', lastResetTime: 'advance' }],
];

export const SAMPLE_PERSONALITIES: Readonly<Record<string, FakePersonality>> = Object.fromEntries(
  CORPUS_FACTS.map(([sample, facts]) => [sample, corpusPersonality(sample, facts)]),
);

export function personalityFor(sample: string): FakePersonality {
  const found = SAMPLE_PERSONALITIES[sample];
  if (found === undefined) throw new Error(`no fake personality for ${sample}`);
  return found;
}

export function fakeEndpointsFor(sample: string): FakeEndpoints {
  const expectation = CORPUS_EXPECTATIONS.find((candidate) => sampleKey(candidate) === sample);
  if (expectation === undefined) throw new Error(`no corpus expectation for ${sample}`);
  return {
    system: expectation.systemEndpoint,
    bios: expectation.biosGetEndpoint,
    settings: expectation.biosPatchEndpoint,
    resetTarget: expectation.rebootEndpoint,
  };
}

export const X14_PERSONALITY: FakePersonality = {
  settingsSemantics: tagged<SettingsSemantics>(
    'fullEcho',
    'hardwareTranscript',
    `${SUPERMICRO_X14_FIXTURE}: /Bios/SD echoes the live attribute map (reboot-helpers.ts:25-26)`,
  ),
  nestedSections: tagged(false, 'hardwareTranscript', `${SUPERMICRO_X14_FIXTURE}: BIOS Attributes are flat`),
  applyOnReset: SHARED.resetApplies,
  etagPolicy: SHARED.ifMatchWhenSent,
  jobModel: SHARED.noJobs,
  resetModel: tagged<ResetModel>(
    { lastResetTime: 'absent' },
    'hardwareTranscript',
    `${SUPERMICRO_X14_FIXTURE}: the System carries no LastResetTime`,
  ),
  taskModel: SHARED.taskModel,
  postProgress: SHARED.postProgress,
  patchReply: tagged<PatchReply>(
    'bare',
    'assumed',
    'FakeSupermicroBmc answers a BIOS PATCH with a bare 200 (supermicro-tee.testutil.ts:128)',
  ),
};

export const X14_ENDPOINTS: FakeEndpoints = {
  system: '/redfish/v1/Systems/1',
  bios: SUPERMICRO_BIOS_PATH,
  settings: SUPERMICRO_SD_PATH,
  resetTarget: SUPERMICRO_RESET_PATH,
};

export function x14Transcript(): Transcript {
  const fixture = loadSupermicroTeeFixture(SUPERMICRO_X14_FIXTURE);
  return Transcript.parse({
    '/redfish': { v1: '/redfish/v1' },
    ...fixture.tree,
    [SUPERMICRO_REGISTRY_URI]: fixture.registry,
    [SUPERMICRO_BIOS_PATH]: { ...fixture.tree[SUPERMICRO_BIOS_PATH], Attributes: fixture.attributes },
    [SUPERMICRO_SD_PATH]: { ...fixture.tree[SUPERMICRO_SD_PATH], Attributes: fixture.attributes },
  });
}
