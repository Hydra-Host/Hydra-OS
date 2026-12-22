import { SecretResponse } from '@hydrahost/plugin-sdk/nest';
import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { PluginManagementService } from './plugin-management.service';

@Controller()
export class PluginManagementController {
  constructor(private readonly service: PluginManagementService) {}

  @TsRestHandler(contract.getPluginManagement)
  @SecretResponse()
  getState() {
    return tsRestHandler(contract.getPluginManagement, async () => ({
      status: 200,
      body: await this.service.getState(),
    }));
  }

  @TsRestHandler(contract.addPluginLayerEdit)
  @SecretResponse()
  edit() {
    return tsRestHandler(contract.addPluginLayerEdit, async ({ body }) => ({
      status: 200,
      body: await this.service.edit(body.edit, body.version),
    }));
  }

  @TsRestHandler(contract.addPluginLayerEdits)
  @SecretResponse()
  editBatch() {
    return tsRestHandler(contract.addPluginLayerEdits, async ({ body }) => ({
      status: 200,
      body: await this.service.editBatch(body.edits, body.version),
    }));
  }

  @TsRestHandler(contract.discardPluginLayerPending)
  @SecretResponse()
  discard() {
    return tsRestHandler(contract.discardPluginLayerPending, async ({ body }) => ({
      status: 200,
      body: await this.service.discard(body.version),
    }));
  }

  @TsRestHandler(contract.checkPluginLayerPending)
  @SecretResponse()
  check() {
    return tsRestHandler(contract.checkPluginLayerPending, async () => ({
      status: 200,
      body: await this.service.check(),
    }));
  }

  @TsRestHandler(contract.applyPluginLayerPending)
  @SecretResponse()
  apply() {
    return tsRestHandler(contract.applyPluginLayerPending, async ({ body }) => ({
      status: 200,
      body: await this.service.apply(body.version),
    }));
  }

  @TsRestHandler(contract.listPluginRevisions)
  @SecretResponse()
  listRevisions() {
    return tsRestHandler(contract.listPluginRevisions, async () => ({
      status: 200,
      body: { revisions: await this.service.listRevisions() },
    }));
  }

  @TsRestHandler(contract.rollbackPluginRevision)
  @SecretResponse()
  rollback() {
    return tsRestHandler(contract.rollbackPluginRevision, async ({ params, body }) => ({
      status: 200,
      body: await this.service.rollback(params.number, body.version),
    }));
  }
}
