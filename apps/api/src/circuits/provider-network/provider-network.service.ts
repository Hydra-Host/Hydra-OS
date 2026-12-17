import { Injectable } from '@nestjs/common';
import type { ProviderNetwork, ProviderNetworkListQuery, ProviderNetworkListResponse } from '@repo/api-client';
import {
  ProviderNetworkRecord,
  type CreateProviderNetworkInput,
  type UpdateProviderNetworkInput,
} from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { providerNetworkCircuitCountsForCaller } from '../provider-counts';
import { ProviderNetworkPresenter } from './provider-network.presenter';

@Injectable()
export class ProviderNetworkService {
  constructor(private readonly contextService: ContextService) {}

  async list(query: ProviderNetworkListQuery): Promise<ProviderNetworkListResponse> {
    const result = await ProviderNetworkRecord.listPaginated(query);
    return { ...result, data: await this.presentAll(result.data) };
  }

  async findById(id: string) {
    return this.present(await ProviderNetworkRecord.findByIdOrThrow(id));
  }

  async create(input: CreateProviderNetworkInput) {
    this.contextService.requireInstanceOperator();
    return ProviderNetworkPresenter.toResponse(await ProviderNetworkRecord.createOne(input), 0);
  }

  async update(id: string, input: UpdateProviderNetworkInput) {
    this.contextService.requireInstanceOperator();
    return this.present(await ProviderNetworkRecord.updateById(id, input));
  }

  async delete(id: string) {
    this.contextService.requireInstanceOperator();
    await ProviderNetworkRecord.deleteById(id);
  }

  private async present(record: ProviderNetworkRecord): Promise<ProviderNetwork> {
    const [network] = await this.presentAll([record]);
    return network;
  }

  private async presentAll(records: ProviderNetworkRecord[]): Promise<ProviderNetwork[]> {
    const counts = await providerNetworkCircuitCountsForCaller(records.map((r) => r.data.id));
    return records.map((r) => ProviderNetworkPresenter.toResponse(r, counts.get(r.data.id) ?? 0));
  }
}
