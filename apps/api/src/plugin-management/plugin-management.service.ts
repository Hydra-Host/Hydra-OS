import pluginEntries, {
  checkPluginsConfig,
  databaseLayerRevision,
  diffLayerDocuments,
  EMPTY_LAYER_DOCUMENT,
  layerSnapshotRead,
  OVERLAY_KINDS,
  overlayKey,
  type OverlayKind,
  type OverlayValue,
  overlayVariable,
  parseDbLayerSwitch,
  type PluginLayerDocument,
  pluginManagement,
  pluginStatus,
  readOverlay,
  settingCredentialsProblem,
  settingGuardsSecret,
  settingValueProblem,
} from '@hydrahost/plugins-config';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type PluginCheckResult,
  PluginLayerDocumentSchema,
  type PluginLayerEdit,
  type PluginManagementState,
  type PluginRevision,
} from '@repo/api-client';
import { AuthType } from 'src/auth/identity-context';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';

import { applyLayerEdits } from './apply-edits';
import { BOOT_RECORD_LIVE_WINDOW_MS } from './boot-record.service';
import { maskChange, maskDocument, maskEdit } from './mask-credentials';
import {
  PendingVersionConflict,
  PLUGIN_LAYER_STORE,
  type PluginLayerStore,
  type StoredPending,
  type StoredRevision,
} from './plugin-layer-store';
import { recoveryOf } from './recovery';

const REVISION_LIST_LIMIT = 50;

type WriteResource = 'plugin-config' | 'plugin-grants';
type Lock = PluginManagementState['locks'][number];
type LockTarget = Omit<Lock, 'source'>;
type PluginRow = (typeof pluginStatus.plugins)[number];

// grants are a union over the layers, so the variable locks only the items that it names
const LOCKED_BY: Record<OverlayKind, (row: PluginRow, value: OverlayValue) => LockTarget[]> = {
  ENABLED: (row, value) => (value.enabled === undefined ? [] : [{ area: 'enabled', subject: row.package }]),
  SETTINGS: (row, value) =>
    Object.keys(value.settings ?? {}).map((key) => ({ area: 'setting', subject: row.package, key })),
  GRANTS: (row, value) => (value.grants ?? []).map((item) => ({ area: 'grant', subject: row.id, key: item })),
};

const TOUCHES_GRANTS: Record<PluginLayerEdit['kind'], boolean> = {
  enabled: false,
  setting: false,
  bind: false,
  prefer: false,
  grant: true,
  // a replace edit can carry grants, so it counts as a grant edit
  replace: true,
};

// names the package, contract or plugin of an edit and no value, for the refusal of an edit in a list
function subjectOf(edit: PluginLayerEdit): string {
  switch (edit.kind) {
    case 'enabled':
      return `enabled state of ${edit.package}`;
    case 'setting':
      return `setting ${edit.key} of ${edit.package}`;
    case 'bind':
      return `binding of ${edit.contract}`;
    case 'prefer':
      return `preference of ${edit.contract}`;
    case 'grant':
      return `grant of ${edit.pluginId}`;
    case 'replace':
      return 'replacement of the layer';
    default: {
      const unknown: never = edit;
      throw new Error(`unknown plugin layer edit ${JSON.stringify(unknown)}`);
    }
  }
}

@Injectable()
export class PluginManagementService {
  constructor(
    @Inject(PLUGIN_LAYER_STORE) private readonly store: PluginLayerStore,
    private readonly contextService: ContextService,
    @Logger(PluginManagementService.name) private readonly logger: LoggerService,
  ) {}

  async getState(): Promise<PluginManagementState> {
    this.contextService.requireOperatorAudience();
    const recovery = recoveryOf(parseDbLayerSwitch(process.env));
    if (pluginManagement === 'off') {
      return {
        management: 'off',
        appliedRevision: null,
        bootedRevision: null,
        recovery,
        snapshotStepSeen: false,
        restartRequired: false,
        pending: null,
        pendingVersion: 0,
        layer: PluginLayerDocumentSchema.parse(EMPTY_LAYER_DOCUMENT),
        locks: [],
        processes: [],
        canWriteConfig: false,
        canWriteGrants: false,
      };
    }
    const [latest, pending, pendingVersion, records] = await Promise.all([
      this.store.latestRevision(),
      this.store.pending(),
      this.store.pendingVersion(),
      this.store.liveBootRecords(BOOT_RECORD_LIVE_WINDOW_MS),
    ]);
    const layer = latest?.document ?? EMPTY_LAYER_DOCUMENT;
    const appliedRevision = latest?.number ?? null;
    const bootedRevision = databaseLayerRevision ?? null;
    return {
      management: pluginManagement,
      appliedRevision,
      bootedRevision,
      recovery,
      snapshotStepSeen: this.snapshotStepSeen(recovery),
      // with the recovery switch set, a restart alone does not load the applied revision
      restartRequired:
        recovery === null &&
        (appliedRevision !== bootedRevision || records.some(({ revision }) => revision !== appliedRevision)),
      pending: pending === null ? null : this.pendingView(layer, pending),
      pendingVersion,
      // the contract schema gives the type of the route; the stored document has passed the hub schema
      layer: maskDocument(PluginLayerDocumentSchema.parse(layer)),
      locks: this.locks(),
      processes: records.map(({ hostname, revision, lastSeenAt }) => ({
        hostname,
        revision,
        lastSeenAt: lastSeenAt.toISOString(),
      })),
      canWriteConfig: this.canWrite('plugin-config'),
      canWriteGrants: this.canWrite('plugin-grants'),
    };
  }

  edit(edit: PluginLayerEdit, version: number): Promise<PluginManagementState> {
    return this.addEdits([edit], version, false);
  }

  editBatch(edits: readonly PluginLayerEdit[], version: number): Promise<PluginManagementState> {
    return this.addEdits(edits, version, true);
  }

  private async addEdits(
    added: readonly PluginLayerEdit[],
    version: number,
    namePosition: boolean,
  ): Promise<PluginManagementState> {
    this.requireWrite(this.resourcesOf(added));
    this.requireGuardedSettings(added);
    if (added.length === 0) throw new BadRequestException('The request holds no edit.');
    const [latest, pending] = await Promise.all([this.store.latestRevision(), this.store.pending()]);
    const authorEmail = this.contextService.email;
    let edits = pending?.edits ?? [];
    let before = this.candidate(latest, edits);
    const targets: LockTarget[] = [];
    for (const [index, edit] of added.entries()) {
      const next = [...edits, { edit, authorEmail }];
      try {
        // an edit that the layer schema refuses stops here, before it reaches the store
        const after = this.candidate(latest, next);
        this.assertNotLocked(edit, before, after);
        this.assertSettingValues(edit, before, after);
        targets.push(...this.auditTargets(edit, before, after));
        before = after;
      } catch (error) {
        if (!namePosition || !(error instanceof BadRequestException)) throw error;
        throw new BadRequestException(`Edit ${index + 1} (${subjectOf(edit)}) is refused: ${error.message}`);
      }
      edits = next;
    }
    await this.guardVersion(() => this.store.savePending({ baseRevision: latest?.number ?? null, edits }, version));
    this.logAudit('Plugin config edit added', targets);
    return this.getState();
  }

  async discard(version: number): Promise<PluginManagementState> {
    this.requireWrite(['plugin-config']);
    const [latest, pending] = await Promise.all([this.store.latestRevision(), this.store.pending()]);
    await this.guardVersion(() => this.store.clearPending(version));
    this.logAudit(
      'Plugin config pending changes discarded',
      pending?.version === version ? this.pendingTargets(latest, pending) : [],
    );
    return this.getState();
  }

  async check(): Promise<PluginCheckResult> {
    this.requireWrite(['plugin-config']);
    const [latest, pending, pendingVersion] = await Promise.all([
      this.store.latestRevision(),
      this.store.pending(),
      this.store.pendingVersion(),
    ]);
    const result = checkPluginsConfig({ layer: this.candidate(latest, pending?.edits ?? []) });
    return {
      ok: result.ok,
      errors: result.errors,
      warnings: result.warnings,
      version: pending?.version ?? pendingVersion,
    };
  }

  async apply(version: number): Promise<PluginManagementState> {
    this.requireWrite(['plugin-config']);
    this.requireSnapshotStep();
    const [latest, pending] = await Promise.all([this.store.latestRevision(), this.store.pending()]);
    if (pending === null) throw new BadRequestException('There are no pending changes to apply.');
    const pendingEdits = pending.edits.map(({ edit }) => edit);
    if (this.touchesGrants(pendingEdits)) this.requireWrite(['plugin-grants']);
    this.requireGuardedSettings(pendingEdits);
    const candidate = this.candidate(latest, pending.edits);
    const changes = diffLayerDocuments(latest?.document ?? EMPTY_LAYER_DOCUMENT, candidate);
    if (changes.length === 0) throw new BadRequestException('The pending changes do not change the plugin config.');
    const result = checkPluginsConfig({ layer: candidate });
    if (!result.ok) {
      // the check errors can quote setting values, so the message names the check and carries none
      throw new BadRequestException('The hub cannot boot with these changes. Run the check to see the problems.');
    }
    const audit = this.contextService.buildAuditPayload();
    const revision = await this.guardVersion(() =>
      this.store.applyPending(
        { document: candidate, changes, authorId: audit.triggeredBy, authorEmail: audit.triggeredByEmail },
        version,
      ),
    );
    const authors = new Set(pending.edits.flatMap(({ authorEmail }) => (authorEmail === null ? [] : [authorEmail])));
    this.logger.log(
      `Plugin config revision ${revision.number} applied with ${changes.length} change(s) | authors=${[...authors].join(',')} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
    return this.getState();
  }

  async listRevisions(): Promise<PluginRevision[]> {
    this.contextService.requireOperatorAudience();
    if (pluginManagement === 'off') return [];
    const revisions = await this.store.listRevisions(REVISION_LIST_LIMIT);
    return revisions.map((revision) => this.revisionView(revision));
  }

  async rollback(number: number, version: number): Promise<PluginManagementState> {
    this.requireWrite(['plugin-config', 'plugin-grants']);
    this.requireSnapshotStep();
    const [latest, pending, target] = await Promise.all([
      this.store.latestRevision(),
      this.store.pending(),
      this.store.revision(number),
    ]);
    if (target === null) throw new NotFoundException(`Revision ${number} not found`);
    const audit = this.contextService.buildAuditPayload();
    const edit: PluginLayerEdit = { kind: 'replace', document: PluginLayerDocumentSchema.parse(target.document) };
    const applied = latest?.document ?? EMPTY_LAYER_DOCUMENT;
    this.assertNotLocked(edit, applied, target.document);
    this.assertNoUrlCredentials(edit, applied, target.document);
    // the documents decide, not the number: an older revision can hold the same content
    if (diffLayerDocuments(this.candidate(latest, pending?.edits ?? []), target.document).length === 0) {
      throw new BadRequestException(
        pending === null
          ? `The config layer already equals revision ${number}.`
          : `The pending changes already give revision ${number}.`,
      );
    }
    if (diffLayerDocuments(latest?.document ?? EMPTY_LAYER_DOCUMENT, target.document).length === 0) {
      // a replace edit with no change is never stored: the rollback only removes the pending set
      const state = await this.discard(version);
      this.logger.log(
        `Plugin config rollback to revision ${number} discarded the pending changes | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
      );
      return state;
    }
    await this.guardVersion(() =>
      this.store.savePending(
        { baseRevision: latest?.number ?? null, edits: [{ edit, authorEmail: audit.triggeredByEmail }] },
        version,
      ),
    );
    this.logger.log(
      `Plugin config rollback to revision ${number} prepared | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
    return this.getState();
  }

  // the order is fixed: a hub with management off has no write routes, an API key and staff are
  // refused whatever they hold, and the permission check comes last
  private requireWrite(resources: readonly WriteResource[]): void {
    if (pluginManagement === 'off') throw new NotFoundException();
    if (this.contextService.identity?.authType !== AuthType.Session) {
      throw new ForbiddenException('This action needs a signed-in session');
    }
    if (this.contextService.isStaff) throw new ForbiddenException('Operator access required');
    for (const resource of resources) this.contextService.requireOperatorPermission(resource, 'write');
  }

  // the recovery switch off removes the snapshot, so a hub in that mode proves nothing and applies freely
  private snapshotStepSeen(recovery: ReturnType<typeof recoveryOf>): boolean {
    return layerSnapshotRead || recovery === 'off';
  }

  private requireSnapshotStep(): void {
    if (this.snapshotStepSeen(recoveryOf(parseDbLayerSwitch(process.env)))) return;
    throw new BadRequestException(
      'This hub did not read the plugin config snapshot at start, so the snapshot step did not run. The next start would not load a new revision. Start the hub through its entrypoint, which runs the step.',
    );
  }

  private canWrite(resource: WriteResource): boolean {
    return (
      this.contextService.identity?.authType === AuthType.Session &&
      !this.contextService.isStaff &&
      this.contextService.isOperatorAudience &&
      this.contextService.hasPermission(resource, 'write')
    );
  }

  private resourcesOf(edits: readonly PluginLayerEdit[]): WriteResource[] {
    return this.touchesGrants(edits) ? ['plugin-config', 'plugin-grants'] : ['plugin-config'];
  }

  private touchesGrants(edits: readonly PluginLayerEdit[]): boolean {
    return edits.some((edit) => TOUCHES_GRANTS[edit.kind]);
  }

  // a setting of a plugin that holds a secret can redirect the secret, so it is a grant-level change
  private requireGuardedSettings(edits: readonly PluginLayerEdit[]): void {
    const guarded = edits.find((edit) => edit.kind === 'setting' && this.guardsSecret(edit.package, edit.key));
    if (guarded === undefined || guarded.kind !== 'setting') return;
    try {
      this.requireWrite(['plugin-grants']);
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      throw new ForbiddenException(
        `Setting ${guarded.key} of ${guarded.package} belongs to a plugin that holds a secret. A change of it needs the plugin-grants:write permission as well as plugin-config:write, because the setting can change the host that receives the secret.`,
      );
    }
  }

  private guardsSecret(packageName: string, key: string): boolean {
    const schema = this.configSchemaOf(packageName);
    return schema !== undefined && settingGuardsSecret({ schema, key });
  }

  private candidate(latest: StoredRevision | null, edits: StoredPending['edits']): PluginLayerDocument {
    try {
      return applyLayerEdits(
        latest?.document ?? EMPTY_LAYER_DOCUMENT,
        edits.map(({ edit }) => edit),
      );
    } catch {
      // the schema error can quote a setting value
      throw new BadRequestException('The edit is not valid for the plugin config layer.');
    }
  }

  private pendingView(
    layer: PluginLayerDocument,
    pending: StoredPending,
  ): NonNullable<PluginManagementState['pending']> {
    const edits = pending.edits.map(({ edit }) => edit);
    return {
      version: pending.version,
      baseRevision: pending.baseRevision,
      edits: edits.map(maskEdit),
      changes: diffLayerDocuments(layer, applyLayerEdits(layer, edits)).map(maskChange),
      authors: [...new Set(pending.edits.flatMap(({ authorEmail }) => (authorEmail === null ? [] : [authorEmail])))],
    };
  }

  private revisionView(revision: StoredRevision): PluginRevision {
    return {
      number: revision.number,
      authorEmail: revision.authorEmail,
      appliedAt: revision.appliedAt.toISOString(),
      changes: revision.changes.map(maskChange),
    };
  }

  private locks(): Lock[] {
    const overlay = readOverlay(process.env);
    return pluginStatus.plugins.flatMap((row): Lock[] => {
      const value = overlay.get(overlayKey(row.id));
      if (value === undefined) return [];
      return OVERLAY_KINDS.flatMap((kind) =>
        LOCKED_BY[kind](row, value).map((target) => ({ ...target, source: overlayVariable(row.id, kind) })),
      );
    });
  }

  private auditTargets(edit: PluginLayerEdit, before: PluginLayerDocument, after: PluginLayerDocument): LockTarget[] {
    switch (edit.kind) {
      case 'bind':
        return [{ area: 'bind', subject: edit.contract, ...(edit.key === undefined ? {} : { key: edit.key }) }];
      case 'prefer':
        return [{ area: 'prefer', subject: edit.contract }];
      default:
        return this.lockTargets(edit, before, after);
    }
  }

  private pendingTargets(latest: StoredRevision | null, pending: StoredPending): LockTarget[] {
    const before = latest?.document ?? EMPTY_LAYER_DOCUMENT;
    const after = this.candidate(latest, pending.edits);
    return pending.edits.flatMap(({ edit }) => this.auditTargets(edit, before, after));
  }

  // names the area, subject and key of each target and never a value
  private logAudit(message: string, targets: readonly LockTarget[]): void {
    const audit = this.contextService.buildAuditPayload();
    const named = targets.map(({ area, subject, key }) =>
      [area, subject, key].filter((part) => part !== undefined).join(':'),
    );
    this.logger.log(`${message} | targets=${named.join(',')} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`);
  }

  // a replace edit is checked by its differences: a rollback must not change a value that a variable sets
  private lockTargets(edit: PluginLayerEdit, before: PluginLayerDocument, after: PluginLayerDocument): LockTarget[] {
    switch (edit.kind) {
      case 'enabled':
        return [{ area: 'enabled', subject: edit.package }];
      case 'setting':
        return [{ area: 'setting', subject: edit.package, key: edit.key }];
      case 'grant':
        return [{ area: 'grant', subject: edit.pluginId, key: edit.item }];
      case 'replace':
        return diffLayerDocuments(before, after);
      case 'bind':
      case 'prefer':
        return [];
      default: {
        const unknown: never = edit;
        throw new Error(`unknown plugin layer edit ${JSON.stringify(unknown)}`);
      }
    }
  }

  private assertNotLocked(edit: PluginLayerEdit, before: PluginLayerDocument, after: PluginLayerDocument): void {
    const targets = this.lockTargets(edit, before, after);
    const lock = this.locks().find((held) =>
      targets.some((target) => target.area === held.area && target.subject === held.subject && target.key === held.key),
    );
    if (lock !== undefined)
      throw new BadRequestException(
        `The environment variable ${lock.source} sets this value. Change the variable to change the value.`,
      );
  }

  private assertSettingValues(edit: PluginLayerEdit, before: PluginLayerDocument, after: PluginLayerDocument): void {
    for (const { subject, key, value } of this.settingValues(edit, before, after)) {
      const problem = this.settingProblem(subject, key, value);
      if (problem !== undefined) throw new BadRequestException(`Setting ${key} of ${subject} ${problem}.`);
    }
  }

  // a revision can hold values that the schema refuses now, so a rollback checks only for a credential
  private assertNoUrlCredentials(edit: PluginLayerEdit, before: PluginLayerDocument, after: PluginLayerDocument): void {
    for (const { subject, key, value } of this.settingValues(edit, before, after)) {
      const problem = settingCredentialsProblem(value);
      if (problem !== undefined) throw new BadRequestException(`Setting ${key} of ${subject} ${problem}.`);
    }
  }

  // a replace edit is checked by the settings that it sets or changes, as a list of setting edits is
  private settingValues(
    edit: PluginLayerEdit,
    before: PluginLayerDocument,
    after: PluginLayerDocument,
  ): { subject: string; key: string; value: unknown }[] {
    if (edit.kind === 'setting') {
      return edit.remove === true || edit.value === undefined
        ? []
        : [{ subject: edit.package, key: edit.key, value: edit.value }];
    }
    if (edit.kind !== 'replace') return [];
    return diffLayerDocuments(before, after).flatMap((change) =>
      change.area === 'setting' && change.key !== undefined && change.after !== undefined
        ? [{ subject: change.subject, key: change.key, value: change.after }]
        : [],
    );
  }

  // a plugin that is not installed, or that has no config schema, has no schema to check a value against, but a credential is refused whatever the schema holds
  private settingProblem(packageName: string, key: string, value: unknown): string | undefined {
    const schema = this.configSchemaOf(packageName);
    const problem = schema === undefined ? undefined : settingValueProblem({ schema, key, value });
    return problem ?? settingCredentialsProblem(value);
  }

  private configSchemaOf(packageName: string) {
    const row = pluginStatus.plugins.find((plugin) => plugin.package === packageName);
    return pluginEntries.find((entry) => entry.plugin.id === row?.id)?.plugin.configSchema;
  }

  private async guardVersion<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof PendingVersionConflict) throw new ConflictException(error.message);
      throw error;
    }
  }
}
