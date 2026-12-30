import { Injectable } from '@nestjs/common';
import type {
  CreateFacilityRequest,
  Facility,
  FacilityDetail,
  FacilityListQuery,
  FacilityListResponse,
  UpdateFacilityRequest,
} from '@repo/api-client';
import { FacilityRecord, facilityChildCounts } from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { SupportContactRecord } from 'src/common/support-contact.record';
import { LoggerService } from 'src/logger/logger.service';
import { FacilityPresenter } from './facility.presenter';

@Injectable()
export class FacilitiesService {
  constructor(
    private readonly contextService: ContextService,
    @Logger(FacilitiesService.name) private readonly logger: LoggerService,
  ) {}

  async list(query: FacilityListQuery): Promise<FacilityListResponse> {
    this.contextService.requirePermission('dcim', 'read');
    const page = await FacilityRecord.listPaginated(query);
    const countsFor = await facilityChildCounts(page.data.map((record) => record.data.id));
    return {
      ...page,
      data: page.data.map((record) => FacilityPresenter.toResponse(record, countsFor(record.data.id))),
    };
  }

  async findById(id: string): Promise<FacilityDetail> {
    this.contextService.requirePermission('dcim', 'read');
    const record = await FacilityRecord.findByIdOrThrow(id);
    const [countsFor, contacts] = await Promise.all([
      facilityChildCounts([id]),
      SupportContactRecord.listFor('facilityId', id),
    ]);
    return FacilityPresenter.toDetailResponse(record, countsFor(id), contacts);
  }

  async create(input: CreateFacilityRequest): Promise<Facility> {
    this.contextService.requireInstanceOperator();
    const record = await FacilityRecord.createOne(input);
    this.audit('created', record);
    return FacilityPresenter.toResponse(record, { colocations: 0, contacts: 0 });
  }

  async update(id: string, input: UpdateFacilityRequest): Promise<Facility> {
    this.contextService.requireInstanceOperator();
    const record = await FacilityRecord.updateById(id, input);
    this.audit('updated', record);
    return this.present(record);
  }

  async delete(id: string): Promise<void> {
    this.contextService.requireInstanceOperator();
    const record = await FacilityRecord.deleteGuarded(id);
    this.audit('deleted', record);
  }

  private async present(record: FacilityRecord): Promise<Facility> {
    const countsFor = await facilityChildCounts([record.data.id]);
    return FacilityPresenter.toResponse(record, countsFor(record.data.id));
  }

  private audit(verb: 'created' | 'updated' | 'deleted', record: FacilityRecord): void {
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(`Facility ${verb}: ${record.data.id} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`);
  }
}
