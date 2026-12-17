import { Injectable } from '@nestjs/common';
import type { ProviderListQuery, ProviderListResponse } from '@repo/api-client';
import { ProviderRecord, type CreateProviderInput, type UpdateProviderInput } from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { providerCountsForCaller } from '../provider-counts';
import { ProviderPresenter } from './provider.presenter';

@Injectable()
export class ProviderService {
  constructor(private readonly contextService: ContextService) {}

  async list(query: ProviderListQuery): Promise<ProviderListResponse> {
    const result = await ProviderRecord.listPaginated(query);
    return { ...result, data: await this.presentAll(result.data) };
  }

  async findById(id: string) {
    return this.present(await ProviderRecord.findByIdOrThrow(id));
  }

  async create(input: CreateProviderInput) {
    this.contextService.requireInstanceOperator();
    return ProviderPresenter.toResponse(await ProviderRecord.createOne(input), { circuitCount: 0, networkCount: 0 });
  }

  async update(id: string, input: UpdateProviderInput) {
    this.contextService.requireInstanceOperator();
    return this.present(await ProviderRecord.updateById(id, input));
  }

  async delete(id: string) {
    this.contextService.requireInstanceOperator();
    await ProviderRecord.deleteById(id);
  }

  private async present(record: ProviderRecord) {
    const [provider] = await this.presentAll([record]);
    return provider;
  }

  private async presentAll(records: ProviderRecord[]) {
    const counts = await providerCountsForCaller(records.map((record) => record.data.id));
    return records.map((record) =>
      ProviderPresenter.toResponse(record, {
        circuitCount: counts.circuits.get(record.data.id) ?? 0,
        networkCount: counts.networks.get(record.data.id) ?? 0,
      }),
    );
  }
}
