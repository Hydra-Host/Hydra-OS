import {
  chassisIdentitySchema,
  decideStack,
  identityReadBudget,
  readIdentityDocuments,
  resolveRedfishIdentity,
  systemLinkPath,
  type ChassisIdentity,
  type FetchedDocument,
  type IdentityDocuments,
  type IdentityRuleLookup,
  type RedfishIdentity,
} from '@repo/redfish-identity';
import { isRecord } from '@repo/utils';

import type { BmcResponse } from '../transport/bmc-response.js';
import { isEmptyRecord, logger } from '../vendor/base/base.js';
import { collectEthernetInterfaceMacs } from '../vendor/base/boot-helpers.js';
import type { RedfishBootHandler } from '../vendor/base/boot.js';

const APP_CLASS = 'adapters-redfish';

export interface RedfishIdentityPort {
  resolve(): Promise<RedfishIdentity>;
  findSystemUuid(): Promise<string | null>;
  findHostNicMacs(): Promise<string[]>;
}

export type IdentityProbeDeps = {
  readonly rules: IdentityRuleLookup;
  readonly isPlaceholder: (value: string) => boolean;
};

type ProbeOutcome = { readonly identity: RedfishIdentity; readonly systemPath: string | null };

function documentOf(response: BmcResponse): FetchedDocument {
  if (response.kind === 'unreachable') return { kind: 'failed', reason: 'noResponse' };
  if (response.body.kind === 'text') return { kind: 'failed', reason: 'notJson' };
  if (response.kind === 'httpError') return { kind: 'failed', reason: 'httpError' };
  const { value } = response.body;
  return isRecord(value) && !isEmptyRecord(value)
    ? { kind: 'read', body: value }
    : { kind: 'failed', reason: 'unreadable' };
}

export class RedfishIdentityProbe implements RedfishIdentityPort {
  private outcome: Promise<ProbeOutcome> | null = null;

  constructor(
    private readonly handler: RedfishBootHandler,
    private readonly rootPath: string | null,
    private readonly deps: IdentityProbeDeps,
  ) {}

  async resolve(): Promise<RedfishIdentity> {
    return (await this.probeOnce()).identity;
  }

  async findSystemUuid(): Promise<string | null> {
    return (await this.probeOnce()).identity.systemUuid;
  }

  async findHostNicMacs(): Promise<string[]> {
    const { systemPath } = await this.probeOnce();
    return systemPath === null ? [] : collectEthernetInterfaceMacs(this.handler, systemPath);
  }

  private probeOnce(): Promise<ProbeOutcome> {
    this.outcome ??= this.probe();
    return this.outcome;
  }

  private async probe(): Promise<ProbeOutcome> {
    const { documents, systemPath, failure } = await readIdentityDocuments(this.rootPath, (path) =>
      this.fetchDocument(path),
    );
    const chassis = failure === null ? await this.readChassis(documents) : null;
    return { identity: resolveRedfishIdentity({ documents, chassis, readFailure: failure, ...this.deps }), systemPath };
  }

  private async readChassis(documents: IdentityDocuments): Promise<ChassisIdentity | null> {
    const decision = decideStack(documents, this.deps.rules);
    if (decision.kind !== 'resolved' || identityReadBudget(this.deps.rules(decision.match.stack)) !== 5) return null;
    const path = systemLinkPath(documents.system, 'Chassis');
    if (path === null) return null;
    const fetched = await this.fetchDocument(path);
    return fetched.kind === 'read' ? chassisIdentitySchema.parse(fetched.body) : null;
  }

  private async fetchDocument(path: string): Promise<FetchedDocument> {
    const fetched = documentOf(await this.handler.readResponse(path));
    if (fetched.kind === 'failed') {
      logger.warning(`identity read of ${path} failed: ${fetched.reason}`, {
        jobId: this.handler.jobId,
        appClassName: APP_CLASS,
      });
    }
    return fetched;
  }
}
