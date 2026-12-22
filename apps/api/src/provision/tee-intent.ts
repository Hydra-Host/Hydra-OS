import { BadRequestException } from '@nestjs/common';
import { ServerSpecHelper, type ServerSpecsInput } from '@repo/device-domain';
import { LAYER_SLUGS } from '@repo/layers';
import { platformVariant } from 'src/zctrl/lifecycle/platform-slug';

export type ConfidentialComputeIntent = 'teeOn' | 'unspecified';

export type TeeIntentSignals = {
  tee: boolean | null | undefined;
  operatingSystemSlug: string | null | undefined;
  customizations: readonly string[] | null | undefined;
};

const TEE_ON_SIGNALS = {
  teeFlag: (signals: TeeIntentSignals) => Boolean(signals.tee),
  osVariant: (signals: TeeIntentSignals) => platformVariant(signals.operatingSystemSlug ?? '') === 'tee',
  teeSetupLayer: (signals: TeeIntentSignals) => (signals.customizations ?? []).includes(LAYER_SLUGS.tee.TEE_SETUP),
} satisfies Record<string, (signals: TeeIntentSignals) => boolean>;

export function requestedTeeIntent(signals: TeeIntentSignals): ConfidentialComputeIntent {
  return Object.values(TEE_ON_SIGNALS).some((isSet) => isSet(signals)) ? 'teeOn' : 'unspecified';
}

export function validateTeeRequest(signals: TeeIntentSignals, device: ServerSpecsInput): void {
  if (requestedTeeIntent(signals) === 'teeOn' && !ServerSpecHelper.isTeeCapable(device)) {
    throw new BadRequestException('TEE is not supported on this device');
  }
}
