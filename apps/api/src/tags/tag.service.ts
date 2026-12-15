import { BadRequestException, Injectable } from '@nestjs/common';
import {
  TAGGABLE_PERMISSIONS,
  type CreateTagRequest,
  type ObjectTagsResponse,
  type ReplaceObjectTagsRequest,
  type TagAssignment,
  type TagAssignmentInput,
  type TagAssignmentListQuery,
  type TagAssignmentListResponse,
  type TagFilterOptionsResponse,
  type TagListQuery,
  type TagListResponse,
  type TagObjectTypeValue,
  type TagWithCounts,
  type UpdateTagRequest,
} from '@repo/api-client';
import {
  assignableScope,
  objectTags,
  requireTaggable,
  resolveTaggedObjects,
  TagAssignmentRepository,
  tagFilterOptions,
  tagIdsForObjectTypes,
  TagRepository,
  visibleAssignments,
  visibleObjectIds,
  type TaggableObject,
} from '@repo/tags';
import { changelogSnapshot } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { IpamChangelogWriter } from 'src/ipam/changelog/changelog.writer';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

@Injectable()
export class TagService {
  private readonly repo: TagRepository;

  constructor(
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
    private readonly assignments: TagAssignmentRepository,
    @Logger(TagService.name) private readonly logger: LoggerService,
    private readonly changelog: IpamChangelogWriter,
  ) {
    this.repo = new TagRepository(prisma);
  }

  private get organizationId(): string {
    return this.contextService.organizationId;
  }

  async list(query: TagListQuery): Promise<TagListResponse> {
    this.contextService.requirePermission('tag', 'read');
    const ids = await tagIdsForObjectTypes(this.assignments, this.organizationId, query);
    const page = await this.repo.listPaginated(query, {
      organizationId: this.organizationId,
      includeGlobal: true,
      ids,
    });
    return { ...page, data: await this.attachCounts(page.data) };
  }

  async filterOptions(objectType: TagObjectTypeValue): Promise<TagFilterOptionsResponse> {
    this.contextService.requirePermission('tag', 'read');
    return tagFilterOptions(this.assignments, this.repo, objectType, this.organizationId);
  }

  async findById(id: string): Promise<TagWithCounts> {
    this.contextService.requirePermission('tag', 'read');
    const [tag] = await this.attachCounts([await this.repo.findById(id, this.organizationId)]);
    return tag;
  }

  async create(input: CreateTagRequest) {
    this.contextService.requirePermission('tag', 'create');
    const created = await this.repo.create(input, this.organizationId);
    await this.changelog.record('Tag', created.id, null, changelogSnapshot(created));
    return created;
  }

  async update(id: string, input: UpdateTagRequest) {
    this.contextService.requirePermission('tag', 'update');
    const before = await this.repo.findById(id, this.organizationId);
    const updated = await this.repo.update(id, input, this.organizationId);
    await this.changelog.record('Tag', id, changelogSnapshot(before), changelogSnapshot(updated));
    return updated;
  }

  async delete(id: string) {
    this.contextService.requirePermission('tag', 'delete');
    const deleted = await this.repo.delete(id, this.organizationId);
    await this.changelog.record('Tag', id, changelogSnapshot(deleted), null);
    return deleted;
  }

  async assign(tagId: string, input: TagAssignmentInput): Promise<TagAssignment> {
    const target = await this.requireTaggable(tagId, input);
    const before = await this.tagIdsOn(input);
    await this.assignments.assign(tagId, input.objectType, input.objectId);
    await this.recordTagChange(input, () => before);
    this.audit(`Tag ${tagId} assigned to`, input, target);
    return { tagId, ...input };
  }

  async unassign(tagId: string, input: TagAssignmentInput): Promise<void> {
    const target = await this.requireTaggable(tagId, input);
    const before = await this.tagIdsOn(input);
    await this.assignments.unassign(tagId, input.objectType, input.objectId);
    await this.recordTagChange(input, () => before);
    this.audit(`Tag ${tagId} removed from`, input, target);
  }

  async listAssignments(tagId: string, query: TagAssignmentListQuery): Promise<TagAssignmentListResponse> {
    this.contextService.requirePermission('tag', 'read');
    const [, page] = await Promise.all([
      this.repo.findById(tagId, this.organizationId),
      this.assignments.listByTag(tagId, query, visibleAssignments(this.organizationId, query.objectType)),
    ]);

    const objects = await resolveTaggedObjects(this.prisma, page.data, this.organizationId);

    const data = page.data.flatMap((row) => {
      const object = objects.get(`${row.objectType}:${row.objectId}`);
      return object ? [{ ...row, name: object.name, device: object.device, zone: object.zone }] : [];
    });
    const dropped = page.data.length - data.length;
    return { data, meta: { ...page.meta, totalItems: page.meta.totalItems - dropped } };
  }

  async getObjectTags(input: TagAssignmentInput): Promise<ObjectTagsResponse> {
    this.contextService.requirePermission('tag', 'read');
    const [, tags] = await Promise.all([this.requireVisible(input), this.objectTags(input)]);
    return tags;
  }

  async replaceObjectTags(
    input: TagAssignmentInput,
    { tagIds }: ReplaceObjectTagsRequest,
  ): Promise<ObjectTagsResponse> {
    const permission = TAGGABLE_PERMISSIONS[input.objectType];
    this.contextService.requirePermission(permission.resource, permission.action);
    const [target, visibleIds] = await Promise.all([
      this.requireVisible(input),
      this.repo.findVisibleIds(tagIds, this.organizationId),
    ]);
    const missing = tagIds.filter((id) => !visibleIds.includes(id));
    if (missing.length > 0) throw new BadRequestException(`Tag not found: ${missing.join(', ')}`);

    const { added, removed } = await this.assignments.replaceForObject(
      input.objectType,
      input.objectId,
      tagIds,
      assignableScope(this.organizationId),
    );
    if (added.length > 0 || removed.length > 0) {
      await this.recordTagChange(input, (after) => [...after.filter((id) => !added.includes(id)), ...removed].sort());
    }
    this.audit(`Tags replaced (added=[${added.join(', ')}] removed=[${removed.join(', ')}]) on`, input, target);
    return this.objectTags(input);
  }

  private objectTags({ objectType, objectId }: TagAssignmentInput) {
    return objectTags(this.assignments, this.repo, objectType, objectId, this.organizationId);
  }

  private async tagIdsOn({ objectType, objectId }: TagAssignmentInput): Promise<string[]> {
    const byObject = await this.assignments.tagsByObject(objectType, [objectId]);
    return (byObject.get(objectId) ?? []).map((tag) => tag.id).sort();
  }

  // the tag change has already committed, so a changelog failure must not fail the request
  private async recordTagChange(input: TagAssignmentInput, before: (after: string[]) => string[]): Promise<void> {
    try {
      const after = await this.tagIdsOn(input);
      await this.recordTagSets(input, before(after), after);
    } catch (error) {
      this.logger.error(`Tag changelog failed for ${input.objectType} ${input.objectId}: ${getErrorMessage(error)}`);
    }
  }

  // TagAssignment has no single id, so the changelog keys each object's whole tag set by the object id
  private async recordTagSets(input: TagAssignmentInput, before: string[], after: string[]): Promise<void> {
    if (after.join() === before.join()) return;
    await this.changelog.record(
      'TagAssignment',
      input.objectId,
      { objectType: input.objectType, tagIds: before },
      { objectType: input.objectType, tagIds: after },
    );
  }

  private attachCounts<T extends { id: string }>(tags: T[]) {
    return this.assignments.attachCounts(tags, visibleObjectIds(this.organizationId));
  }

  private requireVisible({ objectType, objectId }: TagAssignmentInput): Promise<TaggableObject> {
    return requireTaggable(this.prisma, objectType, objectId, this.organizationId);
  }

  private async requireTaggable(tagId: string, input: TagAssignmentInput): Promise<TaggableObject> {
    const permission = TAGGABLE_PERMISSIONS[input.objectType];
    this.contextService.requirePermission(permission.resource, permission.action);
    const [, target] = await Promise.all([this.repo.findById(tagId, this.organizationId), this.requireVisible(input)]);
    return target;
  }

  private audit(prefix: string, input: TagAssignmentInput, target: TaggableObject) {
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `${prefix} ${input.objectType} "${target.name}" (${input.objectId}) | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }
}
