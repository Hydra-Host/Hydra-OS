import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateVlanRequest, UpdateVlanRequest, Vlan, VlanListQuery } from '@repo/api-client';
import { TagObjectType } from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import { assignableScope, TagAssignmentRepository } from '@repo/tags';
import { ContextService } from 'src/common/context/context.service';
import { VlanState } from '../shared/ipam.types';
import { VlanEntity } from './vlan.entity';
import { VlanRepository } from './vlan.repository';

@Injectable()
export class VlanService {
  constructor(
    private readonly vlanRepository: VlanRepository,
    private readonly contextService: ContextService,
    private readonly tagAssignments: TagAssignmentRepository,
  ) {}

  async findById(id: string): Promise<Vlan> {
    this.contextService.requirePermission('ipam', 'read');
    return this.presentOne(await this.vlanRepository.restore(id));
  }

  async listVlans(query: VlanListQuery): Promise<PaginatedResult<Vlan>> {
    this.contextService.requirePermission('ipam', 'read');
    const result = await this.vlanRepository.listVlans(query);
    return { ...result, data: await this.present(result.data) };
  }

  async createVlan(input: CreateVlanRequest): Promise<Vlan> {
    this.contextService.requirePermission('ipam', 'create');
    const entity = VlanEntity.create(input, this.contextService.organizationId);
    this.vlanRepository.ensureValidVid(entity.state.vid);
    await this.vlanRepository.ensureReferences(entity);
    return this.presentOne(await this.vlanRepository.createWithConflictGuard(entity));
  }

  async updateVlan(id: string, input: UpdateVlanRequest): Promise<Vlan> {
    this.contextService.requirePermission('ipam', 'update');
    const before = await this.vlanRepository.restore(id);
    const entity = VlanEntity.restore(before);
    entity.applyUpdate(input);
    if (input.vid !== undefined) {
      this.vlanRepository.ensureValidVid(entity.state.vid);
    }
    await this.vlanRepository.ensureReferences(entity);
    return this.presentOne(await this.vlanRepository.updateWithConflictGuard(entity, before));
  }

  async archiveVlan(id: string): Promise<Vlan> {
    this.contextService.requirePermission('ipam', 'delete');
    const before = await this.vlanRepository.restore(id);
    const entity = VlanEntity.restore(before);
    entity.archive();
    return this.presentOne(await this.vlanRepository.save(entity, before));
  }

  private async presentOne(vlan: VlanState): Promise<Vlan> {
    const [presented] = await this.present([vlan]);
    return presented;
  }

  private async present(vlans: VlanState[]): Promise<Vlan[]> {
    const ids = vlans.map((vlan) => vlan.id);
    const [relations, tags] = await Promise.all([
      this.vlanRepository.relationsFor(ids),
      this.tagAssignments.tagsByObject(TagObjectType.VLAN, ids, assignableScope(this.contextService.organizationId)),
    ]);
    return vlans.map((vlan) => {
      const related = relations.get(vlan.id);
      if (!related) throw new NotFoundException('VLAN not found');
      const group = related.vlanGroup && !related.vlanGroup.deletedAt ? related.vlanGroup : null;
      return {
        ...vlan,
        vrf: related.vrf,
        zone: related.zone,
        // An archived VLAN keeps its pointer to a soft deleted group: show neither the group nor its id.
        vlanGroupId: group ? vlan.vlanGroupId : null,
        vlanGroup: group ? { id: group.id, name: group.name } : null,
        prefixCount: related._count.prefixes,
        tags: tags.get(vlan.id) ?? [],
      };
    });
  }
}
