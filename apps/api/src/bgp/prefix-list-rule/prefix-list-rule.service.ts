import { Injectable } from '@nestjs/common';
import type { PrefixListRuleListQuery, PrefixListRuleListResponse, PrefixListRuleWithList } from '@repo/api-client';
import { PrefixListRulePresenter } from './prefix-list-rule.presenter';
import { CreatePrefixListRuleInput, PrefixListRuleRecord, UpdatePrefixListRuleInput } from './prefix-list-rule.record';

@Injectable()
export class PrefixListRuleService {
  async list(query: PrefixListRuleListQuery): Promise<PrefixListRuleListResponse> {
    const page = await PrefixListRuleRecord.listPaginated(query);
    return { ...page, data: page.data.map((row) => PrefixListRulePresenter.toResponseWithList(row)) };
  }

  async findById(id: string): Promise<PrefixListRuleWithList> {
    return PrefixListRulePresenter.toResponseWithList(await PrefixListRuleRecord.findWithListOrThrow(id));
  }

  async create(input: CreatePrefixListRuleInput) {
    const record = await PrefixListRuleRecord.create(input);
    return PrefixListRulePresenter.toResponse(record.data);
  }

  async update(id: string, input: UpdatePrefixListRuleInput) {
    const record = await PrefixListRuleRecord.updateById(id, input);
    return PrefixListRulePresenter.toResponse(record.data);
  }

  async delete(id: string) {
    await PrefixListRuleRecord.deleteById(id);
  }
}
