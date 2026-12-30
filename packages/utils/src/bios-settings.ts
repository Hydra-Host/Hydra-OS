export const BIOS_REFUSAL_REASONS = [
  'readOnly',
  'dependent',
  'valueRejected',
  'notWritable',
  'jobQueueBusy',
  'commitUnsupported',
  'unsupportedPlatform',
  'registryRequired',
] as const;

export type BiosRefusalReason = (typeof BIOS_REFUSAL_REASONS)[number];
