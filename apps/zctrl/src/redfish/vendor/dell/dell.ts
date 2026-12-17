import { asRecord, isEmptyRecord, logger } from '../base/base.js';
import { DellRedfishLib, JobOutcome } from './lib.js';

const APP_CLASS = 'adapters-redfish';

export type DellBiosConfigOutcome = 'jobRefused' | 'lifecycleRan';

export class RedfishDellHandler extends DellRedfishLib {
  async runBiosConfigLifecycle(): Promise<DellBiosConfigOutcome> {
    const baseline = await this.getLastResetTime();

    const biosPath = !isEmptyRecord(this.device.biosPendingParams);
    let jobOutcome: JobOutcome | null = null;
    if (biosPath) {
      const [accepted, jobUrl] = await this.createBiosConfigJob();
      if (!accepted) {
        return 'jobRefused';
      }
      if (jobUrl) {
        jobOutcome = await this.waitForBiosJobTerminal(jobUrl);
      } else {
        jobOutcome = 'stalled';
      }
    } else {
      await this.issueNormalReboot();
    }

    const rebootOutcome = await this.waitForHostReboot(baseline);
    logger.info(`reboot lifecycle terminal state: ${rebootOutcome}`, { jobId: this.jobId, appClassName: APP_CLASS });

    const jobClean = jobOutcome === null || jobOutcome === 'completed';
    if (jobClean && rebootOutcome === 'os_running') {
      this.device.rebootNeeded = false;
    }
    return 'lifecycleRan';
  }

  // iDRAC rejects every BIOS PATCH while a BIOS job is committed, so run it before staging new values
  async applyCommittedBiosJob(): Promise<boolean> {
    const jobUrl = await this.findPendingBiosJobUrl();
    if (!jobUrl) return true;

    logger.warning(`committed bios job ${jobUrl} blocks bios writes; rebooting to apply it first`, {
      jobId: this.jobId,
      appClassName: APP_CLASS,
    });
    const baseline = await this.getLastResetTime();
    await this.issueNormalReboot();
    this.device.lastHostResetAt = Date.now() / 1000;
    const jobOutcome = await this.waitForBiosJobTerminal(jobUrl);
    const rebootOutcome = await this.waitForHostReboot(baseline);
    if (jobOutcome !== 'completed' || rebootOutcome !== 'os_running') {
      logger.error(`committed bios job did not apply (job=${jobOutcome}, reboot=${rebootOutcome})`, {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return false;
    }

    if (this.device.biosGetEndpoint) {
      this.device.biosParams = asRecord((await this.fetch('GET', this.device.biosGetEndpoint, {}))['Attributes']);
    }
    this.device.biosPendingParams = {};
    this.device.rebootNeeded = false;
    return true;
  }
}
