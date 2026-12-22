import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { Public } from '../auth/decorators/public.decorator';
import { PluginsMetaService } from './plugins-meta.service';

@Controller()
export class PluginsMetaController {
  constructor(private readonly pluginsMetaService: PluginsMetaService) {}

  @Public()
  @TsRestHandler(contract.getEnabledPlugins)
  async getEnabledPlugins() {
    return tsRestHandler(contract.getEnabledPlugins, async () => ({
      status: 200,
      body: this.pluginsMetaService.getEnabledPlugins(),
    }));
  }

  // Authenticated (not @Public): the guard must populate identity for operator gating.
  @TsRestHandler(contract.getPluginHostContext)
  async getPluginHostContext() {
    return tsRestHandler(contract.getPluginHostContext, async () => ({
      status: 200,
      body: this.pluginsMetaService.getPluginHostContext(),
    }));
  }

  // authenticated: the service refuses every caller outside the operator audience
  @TsRestHandler(contract.getPluginStatus)
  async getPluginStatus() {
    return tsRestHandler(contract.getPluginStatus, async () => ({
      status: 200,
      body: this.pluginsMetaService.getPluginStatus(),
    }));
  }

  // authenticated: the service refuses every caller outside the operator audience
  @TsRestHandler(contract.getPluginSettings)
  async getPluginSettings() {
    return tsRestHandler(contract.getPluginSettings, async ({ params }) => ({
      status: 200,
      body: this.pluginsMetaService.getPluginSettings(params.pluginId),
    }));
  }
}
