import { Controller, Req, UseFilters, UseGuards } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { fromNodeHeaders } from 'better-auth/node';
import { Request } from 'express';
import { Public } from 'src/auth/decorators/public.decorator';
import { ThrottlerExceptionFilter } from 'src/common/errors/throttler-exception.filter';
import { OrganizationSsoService } from './organization-sso.service';
import { SsoDomainCheckThrottleGuard } from './sso-domain-check.guard';
import { SsoProviderWriteThrottleGuard } from './sso-provider-write.guard';
import { SsoVerifyDomainThrottleGuard } from './sso-verify-domain.guard';

@Controller()
export class OrganizationSsoController {
  constructor(private readonly ssoService: OrganizationSsoService) {}

  @Public()
  @UseGuards(SsoDomainCheckThrottleGuard)
  @UseFilters(ThrottlerExceptionFilter)
  @TsRestHandler(contract.checkSsoDomain)
  async checkSsoDomain() {
    return tsRestHandler(contract.checkSsoDomain, async ({ query }) => {
      const body = await this.ssoService.checkSsoDomain(query.email);
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.getOrganizationSsoProvider)
  async getOrganizationSsoProvider() {
    return tsRestHandler(contract.getOrganizationSsoProvider, async () => {
      const provider = await this.ssoService.getProvider();
      return { status: 200 as const, body: provider };
    });
  }

  @UseGuards(SsoProviderWriteThrottleGuard)
  @UseFilters(ThrottlerExceptionFilter)
  @TsRestHandler(contract.upsertOrganizationSsoProvider)
  async upsertOrganizationSsoProvider(@Req() req: Request) {
    return tsRestHandler(contract.upsertOrganizationSsoProvider, async ({ body }) => {
      const provider = await this.ssoService.upsertProvider(fromNodeHeaders(req.headers), body);
      return { status: 200 as const, body: provider };
    });
  }

  @UseGuards(SsoVerifyDomainThrottleGuard)
  @UseFilters(ThrottlerExceptionFilter)
  @TsRestHandler(contract.verifyOrganizationSsoDomain)
  async verifyOrganizationSsoDomain() {
    return tsRestHandler(contract.verifyOrganizationSsoDomain, async () => {
      const result = await this.ssoService.verifyDomain();
      return { status: 200 as const, body: result };
    });
  }

  @TsRestHandler(contract.deleteOrganizationSsoProvider)
  async deleteOrganizationSsoProvider() {
    return tsRestHandler(contract.deleteOrganizationSsoProvider, async () => {
      const result = await this.ssoService.deleteProvider();
      return { status: 200 as const, body: result };
    });
  }

  @UseGuards(SsoProviderWriteThrottleGuard)
  @UseFilters(ThrottlerExceptionFilter)
  @TsRestHandler(contract.testOrganizationSsoConnection)
  async testOrganizationSsoConnection() {
    return tsRestHandler(contract.testOrganizationSsoConnection, async () => {
      const result = await this.ssoService.testConnection();
      return { status: 200 as const, body: result };
    });
  }

  @TsRestHandler(contract.listSsoRoleMappings)
  async listSsoRoleMappings() {
    return tsRestHandler(contract.listSsoRoleMappings, async () => {
      const body = await this.ssoService.listRoleMappings();
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.upsertSsoRoleMapping)
  async upsertSsoRoleMapping() {
    return tsRestHandler(contract.upsertSsoRoleMapping, async ({ body }) => {
      const mapping = await this.ssoService.upsertRoleMapping(body);
      return { status: 200 as const, body: mapping };
    });
  }

  @TsRestHandler(contract.deleteSsoRoleMapping)
  async deleteSsoRoleMapping() {
    return tsRestHandler(contract.deleteSsoRoleMapping, async ({ params }) => {
      const result = await this.ssoService.deleteRoleMapping(params.mappingId);
      return { status: 200 as const, body: result };
    });
  }
}
