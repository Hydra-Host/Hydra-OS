import { Injectable } from '@nestjs/common';
import { CreateVlanGroupRequest, UpdateVlanGroupRequest, VlanGroup, VlanGroupListQuery } from '@repo/api-client';
import { changelogSnapshot } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { IpamChangelogWriter } from '../changelog/changelog.writer';
import { VlanGroupRepository, type VlanGroupWithRelations } from './vlan-group.repository';

const RELATIONS = ['zone'];

function toVlanGroup({ _count, deletedAt: _deletedAt, ...group }: VlanGroupWithRelations): VlanGroup {
  return { ...group, vlanCount: _count.vlans };
}

@Injectable()
export class VlanGroupService {
  constructor(
    private readonly contextService: ContextService,
    private readonly repo: VlanGroupRepository,
    private readonly changelog: IpamChangelogWriter,
  ) {}

  private get organizationId(): string {
    return this.contextService.organizationId;
  }

  async list(query: VlanGroupListQuery) {
    this.contextService.requirePermission('ipam', 'read');
    const page = await this.repo.list(query, this.organizationId);
    return { ...page, data: page.data.map(toVlanGroup) };
  }

  async findById(id: string) {
    this.contextService.requirePermission('ipam', 'read');
    return toVlanGroup(await this.repo.findById(id, this.organizationId));
  }

  async create(input: CreateVlanGroupRequest) {
    this.contextService.requirePermission('ipam', 'create');
    const created = await this.repo.create(input, this.organizationId);
    await this.changelog.record('VlanGroup', created.id, null, changelogSnapshot(created, RELATIONS));
    return toVlanGroup(created);
  }

  async update(id: string, input: UpdateVlanGroupRequest) {
    this.contextService.requirePermission('ipam', 'update');
    const before = await this.repo.findById(id, this.organizationId);
    const updated = await this.repo.update(id, input, this.organizationId);
    await this.changelog.record(
      'VlanGroup',
      id,
      changelogSnapshot(before, RELATIONS),
      changelogSnapshot(updated, RELATIONS),
    );
    return toVlanGroup(updated);
  }

  async delete(id: string) {
    this.contextService.requirePermission('ipam', 'delete');
    const before = await this.repo.findById(id, this.organizationId);
    const stamped = await this.repo.delete(id, this.organizationId);
    // A soft delete: the stamped row is the after, as the admin API records it.
    await this.changelog.record(
      'VlanGroup',
      id,
      changelogSnapshot(before, RELATIONS),
      changelogSnapshot(stamped, RELATIONS),
    );
  }
}
