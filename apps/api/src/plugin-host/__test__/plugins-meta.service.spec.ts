// PluginsMetaService.getPluginHostContext names the organization of the request context beside the audience facts.
import { PLUGIN_ENABLED_IDS } from '@hydrahost/plugin-sdk';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { ContextService } from '../../common/context/context.service';
import { PluginsMetaService } from '../plugins-meta.service';

async function serviceFor(context: {
  isInstanceOperator: boolean;
  isOperatorAudience: boolean;
  isStaff: boolean;
  organizationId: string;
}): Promise<PluginsMetaService> {
  const module = await Test.createTestingModule({
    providers: [
      PluginsMetaService,
      { provide: ContextService, useValue: context },
      { provide: PLUGIN_ENABLED_IDS, useValue: new Set<string>() },
    ],
  }).compile();
  return module.get(PluginsMetaService);
}

describe('PluginsMetaService.getPluginHostContext', () => {
  it('returns the organization that the request context acts as', async () => {
    const service = await serviceFor({
      isInstanceOperator: false,
      isOperatorAudience: true,
      isStaff: true,
      organizationId: 'org-staff',
    });

    expect(service.getPluginHostContext()).toEqual({
      isInstanceOperator: false,
      isOperatorAudience: true,
      isStaff: true,
      organizationId: 'org-staff',
    });
  });
});
