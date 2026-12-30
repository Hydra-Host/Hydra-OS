import { type JsonRecord, logger } from './base.js';
import { RedfishPowerHandler } from './power.js';
import { vendorProfileFor } from './registry.js';

const APP_CLASS = 'adapters-redfish';

export class RedfishBootHandler extends RedfishPowerHandler {
  async reliableBoot(): Promise<void> {
    await this.setIpmi(true);
    await this.setBootPxe();
    await this.setPxeInterface();
    await vendorProfileFor(this.device).preBootTweaks(this);
  }

  findActiveInterfaces(): Promise<JsonRecord[]> {
    return vendorProfileFor(this.device).findActiveInterfaces(this);
  }

  findHostNicMacs(): Promise<string[]> {
    return vendorProfileFor(this.device).findHostNicMacs(this);
  }

  findSystemUuid(): Promise<string | null> {
    return vendorProfileFor(this.device).findSystemUuid(this);
  }

  setPxeInterface(): Promise<void> {
    return vendorProfileFor(this.device).setPxeInterface(this);
  }

  setBootPxe(): Promise<void> {
    return vendorProfileFor(this.device).setBootPxe(this);
  }

  setIpmi(newSetting: boolean): Promise<void> {
    return vendorProfileFor(this.device).setIpmi(this, newSetting);
  }

  setSecureboot(newSetting: boolean): Promise<void> {
    // Generic guard: the vendor bodies assume the Secure Boot endpoint is known.
    if (!this.device.securebootEndpoint) {
      logger.info("Can't apply new parameters, failed to determine the Secure Boot endpoint", {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return Promise.resolve();
    }
    return vendorProfileFor(this.device).setSecureboot(this, newSetting);
  }

  disableOsBootOptions(): Promise<void> {
    return vendorProfileFor(this.device).disableOsBootOptions(this);
  }
}
