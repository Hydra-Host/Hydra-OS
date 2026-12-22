import { PLUGIN_ENABLED_IDS, type PluginEnabledIds } from '@hydrahost/plugin-sdk';
import {
  contractBindings,
  enabledFrontendPlugins,
  frontendKinds,
  pluginSettings,
  pluginStatus,
} from '@hydrahost/plugins-config';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { type contract } from '@repo/api-client';
import { type z } from 'zod';

import { ContextService } from '../common/context/context.service';

type EnabledPluginsBody = z.infer<(typeof contract.getEnabledPlugins.responses)[200]>;
type PluginHostContextBody = z.infer<(typeof contract.getPluginHostContext.responses)[200]>;
type PluginStatusBody = z.infer<(typeof contract.getPluginStatus.responses)[200]>;
type PluginSettingsBody = z.infer<(typeof contract.getPluginSettings.responses)[200]>;

@Injectable()
export class PluginsMetaService {
  constructor(
    private readonly contextService: ContextService,
    @Inject(PLUGIN_ENABLED_IDS) private readonly enabledPluginIds: PluginEnabledIds,
  ) {}

  getEnabledPlugins(): EnabledPluginsBody {
    return {
      pluginIds: [...this.enabledPluginIds],
      frontendKinds: Object.fromEntries(frontendKinds),
      plugins: enabledFrontendPlugins.map(({ id, version, operatorOnly }) => ({ id, version, operatorOnly })),
      // the route is public: only rows that group slots go out, and never a reason or a layer, which can name a file path
      bindings: contractBindings.rows
        .filter((row) => row.slots.length > 0)
        .map(({ contract, key, provider, candidates, slots }) => ({
          contract,
          key,
          provider,
          candidates: [...candidates],
          slots: [...slots],
        })),
    };
  }

  getPluginHostContext(): PluginHostContextBody {
    const { isInstanceOperator, isOperatorAudience, isStaff, organizationId } = this.contextService;
    return { isInstanceOperator, isOperatorAudience, isStaff, organizationId };
  }

  getPluginStatus(): PluginStatusBody {
    this.contextService.requireOperatorAudience();
    return {
      ...pluginStatus,
      bindings: contractBindings.rows.map((row) => ({
        ...row,
        candidates: [...row.candidates],
        slots: [...row.slots],
      })),
      // a fail-level problem stops the boot, so a running hub never has one
      notices: contractBindings.problems.flatMap((problem) =>
        problem.level === 'fail' ? [] : [{ level: problem.level, code: problem.code, message: problem.message }],
      ),
    };
  }

  getPluginSettings(pluginId: string): PluginSettingsBody {
    this.contextService.requireOperatorAudience();
    const document = pluginSettings(pluginId);
    if (document === undefined) throw new NotFoundException('Plugin not found');
    return document;
  }
}
