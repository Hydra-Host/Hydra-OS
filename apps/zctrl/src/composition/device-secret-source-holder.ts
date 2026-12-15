import type { DeviceSecretSource } from '../monitoring/common/bmc-credentials-lookup.service.js';

export class DeviceSecretSourceNotBoundError extends Error {
  constructor() {
    super(
      'device secret source holder not populated; AppModule must call setDeviceSecretSource ' +
        'via an OnModuleInit hook before any DeviceCredentialResolver or telegraf ' +
        'cred consumer fires.',
    );
    this.name = 'DeviceSecretSourceNotBoundError';
  }
}

let source: DeviceSecretSource | null = null;

export function setDeviceSecretSource(value: DeviceSecretSource): void {
  source = value;
}

export function getDeviceSecretSourceOrThrow(): DeviceSecretSource {
  if (source === null) {
    throw new DeviceSecretSourceNotBoundError();
  }
  return source;
}

export function resetDeviceSecretSourceForTests(): void {
  source = null;
}
