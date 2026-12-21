import { PLUGIN_REQUEST_CONTEXT, type PluginRequestContext } from '@hydrahost/plugin-sdk';
import { PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { Controller, Inject, UseGuards } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { contractFragment } from '../contract';
import { NomadJobsService } from './nomad-jobs.service';

@UseGuards(PluginOperatorGuard)
@Controller()
export class NomadController {
  constructor(
    @Inject(NomadJobsService) private readonly jobs: NomadJobsService,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
  ) {}

  @TsRestHandler(contractFragment.nomadHealth)
  health() {
    return tsRestHandler(contractFragment.nomadHealth, async () => ({
      status: 200 as const,
      body: { ok: true as const, pluginId: 'nomad' as const },
    }));
  }

  @TsRestHandler(contractFragment.nomadValidate)
  validate() {
    return tsRestHandler(contractFragment.nomadValidate, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.validate(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadPlan)
  plan() {
    return tsRestHandler(contractFragment.nomadPlan, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.plan(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadSubmit)
  submit() {
    return tsRestHandler(contractFragment.nomadSubmit, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.submit(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadStatus)
  status() {
    return tsRestHandler(contractFragment.nomadStatus, async ({ query }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.status(query),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadDispatch)
  dispatch() {
    return tsRestHandler(contractFragment.nomadDispatch, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'run');
      return {
        status: 200 as const,
        body: await this.jobs.dispatch(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadLogs)
  logs() {
    return tsRestHandler(contractFragment.nomadLogs, async ({ query }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.logs(query),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadAllocs)
  allocs() {
    return tsRestHandler(contractFragment.nomadAllocs, async ({ query }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.allocs(query),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadJob)
  job() {
    return tsRestHandler(contractFragment.nomadJob, async ({ query }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.readJob(query),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadNodes)
  nodes() {
    return tsRestHandler(contractFragment.nomadNodes, async ({ query }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.nodes(query),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadVarUpsert)
  varUpsert() {
    return tsRestHandler(contractFragment.nomadVarUpsert, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.varUpsert(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadVarExists)
  varExists() {
    return tsRestHandler(contractFragment.nomadVarExists, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'inspect');
      return {
        status: 200 as const,
        body: await this.jobs.varExists(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadVarMerge)
  varMerge() {
    return tsRestHandler(contractFragment.nomadVarMerge, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.varMerge(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadVarCopy)
  varCopy() {
    return tsRestHandler(contractFragment.nomadVarCopy, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.varCopy(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadVarDelete)
  varDelete() {
    return tsRestHandler(contractFragment.nomadVarDelete, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.varDelete(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadStart)
  start() {
    return tsRestHandler(contractFragment.nomadStart, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.start(body),
      };
    });
  }

  @TsRestHandler(contractFragment.nomadStop)
  stop() {
    return tsRestHandler(contractFragment.nomadStop, async ({ body }) => {
      this.ctx.requirePermission('nomad', 'manage');
      return {
        status: 200 as const,
        body: await this.jobs.stop(body),
      };
    });
  }
}
