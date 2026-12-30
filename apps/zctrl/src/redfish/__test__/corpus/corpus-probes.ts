import { getErrorMessage } from '@repo/utils';

import type { BiosWriteOutcome } from '../../bios/write-outcome.js';
import { RedfishIdentityProbe } from '../../identity/identity-probe.js';
import { RedfishDevice, type RedfishRequester } from '../../vendor/base/base.js';
import type { BiosParamValue } from '../../vendor/base/bios.js';
import { RedfishBootHandler } from '../../vendor/base/boot.js';
import { RedfishTeeHandler, type TeeBiosCheck, type TeeVerificationResult } from '../../vendor/base/tee.js';
import { TEST_PROBE_DEPS } from '../identity/probe-tree.js';
import { transcriptRequester } from './replay.js';
import type { ReplaySession, Transcript } from './transcript.js';

export type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export async function settle<T>(action: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    return { ok: false, error: `${error instanceof Error ? error.name : typeof error}: ${getErrorMessage(error)}` };
  }
}

export interface ProbeFingerprint {
  readonly outcome: unknown;
  readonly queried: readonly string[];
  readonly writes: readonly unknown[];
}

export interface CorpusProbeRun {
  readonly session: ReplaySession;
  readonly requestedKeys: readonly string[];
  readonly fingerprint: ProbeFingerprint;
}

export interface CorpusProbe {
  readonly id: string;
  readonly run: (transcript: Transcript) => Promise<CorpusProbeRun>;
}

class ObservedTeeHandler extends RedfishTeeHandler {
  readonly requested: string[] = [];

  override writeBiosParam(
    key: string,
    value: BiosParamValue,
    parentKey: string | null = null,
  ): Promise<BiosWriteOutcome> {
    this.requested.push(key);
    return super.writeBiosParam(key, value, parentKey);
  }

  override verifyBiosSettings(checks: readonly TeeBiosCheck[]): TeeVerificationResult {
    for (const [, key] of checks) this.requested.push(key);
    return super.verifyBiosSettings(checks);
  }
}

class ObservedBootHandler extends RedfishBootHandler {
  readonly requested: string[] = [];

  override writeBiosParam(
    key: string,
    value: BiosParamValue,
    parentKey: string | null = null,
  ): Promise<BiosWriteOutcome> {
    this.requested.push(key);
    return super.writeBiosParam(key, value, parentKey);
  }
}

type ObservedHandler = ObservedTeeHandler | ObservedBootHandler;

function probe<H extends ObservedHandler>(
  id: string,
  create: (device: RedfishDevice, requester: RedfishRequester) => H,
  act: (handler: H) => Promise<unknown>,
): CorpusProbe {
  return {
    id,
    run: async (transcript) => {
      const { requester, session } = transcriptRequester(transcript);
      const handler = create(new RedfishDevice('corpus-job', 'corpus-device', '127.0.0.1', 'corpus', 'corpus'), requester);
      const outcome = await settle(async () => {
        await handler.discover();
        return act(handler);
      });
      return {
        session,
        requestedKeys: [...handler.requested],
        fingerprint: { outcome, queried: [...session.queried], writes: session.writes.map((write) => ({ ...write })) },
      };
    },
  };
}

const teeHandler = (device: RedfishDevice, requester: RedfishRequester): ObservedTeeHandler =>
  new ObservedTeeHandler(device, 'corpus-job', requester);

const bootHandler = (device: RedfishDevice, requester: RedfishRequester): ObservedBootHandler =>
  new ObservedBootHandler(device, 'corpus-job', requester);

export const CORPUS_PROBES: readonly CorpusProbe[] = [
  probe('discovery', bootHandler, async (handler) => ({
    tag: handler.device.tag(),
    interfaces: (await handler.findActiveInterfaces()).length,
  })),
  probe('verify-tee', teeHandler, (handler) => handler.verifyTee()),
  probe('enable-tee', teeHandler, (handler) => handler.setTee(true)),
  probe('disable-tee', teeHandler, (handler) => handler.setTee(false)),
  probe('reliable-boot', bootHandler, async (handler) => {
    await handler.reliableBoot();
    return 'reliable boot returned';
  }),
  probe('identity', bootHandler, async (handler) => {
    const identity = await new RedfishIdentityProbe(handler, handler.device.redfishEndpoint, TEST_PROBE_DEPS).resolve();
    return {
      stack: identity.resolvedStack,
      platformGeneration: identity.platformGeneration.value,
      warning: identity.warning,
    };
  }),
];

const NETWORK_PROTOCOL = '/redfish/v1/Managers/1/NetworkProtocol';
const IDRAC_NETWORK_PROTOCOL = '/redfish/v1/Managers/iDRAC.Embedded.1/NetworkProtocol';
const X13_REGISTRY_ON_X11 = '/registries/BiosAttributeRegistry.v1_0_0.json';
const X13_REGISTRY_MISSES: Readonly<Record<string, readonly string[]>> = {
  discovery: [X13_REGISTRY_ON_X11],
  'verify-tee': [X13_REGISTRY_ON_X11],
  'enable-tee': [X13_REGISTRY_ON_X11],
  'disable-tee': [X13_REGISTRY_ON_X11],
  'reliable-boot': [X13_REGISTRY_ON_X11],
  identity: [X13_REGISTRY_ON_X11],
};

export const FIXTURE_MISSES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  'aivres/ast2600/kr6288-x2-a0-r0-00': { 'reliable-boot': [NETWORK_PROTOCOL] },
  'aivres/openbmc/kr9288x3': { 'reliable-boot': [NETWORK_PROTOCOL] },
  'dell/idrac9/r760xa': { 'reliable-boot': [IDRAC_NETWORK_PROTOCOL] },
  'dell/idrac9/r7615': { 'reliable-boot': [IDRAC_NETWORK_PROTOCOL] },
  'dell/idrac9/xe9680': { 'reliable-boot': [IDRAC_NETWORK_PROTOCOL] },
  'lenovo/xcc3/sr675': { 'reliable-boot': [NETWORK_PROTOCOL] },
  'lenovo/xcc3/sr680a': { 'reliable-boot': [NETWORK_PROTOCOL] },
  'lenovo/xcc3/sr780a': { 'reliable-boot': [NETWORK_PROTOCOL] },
  'supermicro/aspeed/sys-4029gp-trt2': X13_REGISTRY_MISSES,
};

export function fixtureMisses(sample: string, probeId: string): readonly string[] {
  return FIXTURE_MISSES[sample]?.[probeId] ?? [];
}
