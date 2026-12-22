import { envDefault, operatorOrgIdDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

export const NetrisConfigSchema = z
  .object({
    apiUrl: z
      .string()
      .url()
      .default(envDefault('NETRIS_API_URL', 'http://127.0.0.1:9999'))
      .describe('Netris controller base URL (NETRIS_API_URL).'),
    username: z.string().default(envDefault('NETRIS_USERNAME')).describe('Netris API username (NETRIS_USERNAME).'),
    password: secretSetting(z.string())
      .default(envDefault('NETRIS_PASSWORD'))
      .describe('Netris API password (NETRIS_PASSWORD).'),
    allocationCidr: z
      .string()
      .default('172.16.0.0/12')
      .describe('Customer VPC allocation supernet created in Netris + IPAM.'),
    subnetCidr: z.string().default('172.16.0.0/21').describe('Customer VPC primary subnet carved from the allocation.'),
    gatewayIp: z.string().default('172.16.0.1').describe('Default gateway IP for the VPC subnet.'),
    adminOrganizationId: z
      .string()
      .default(operatorOrgIdDefault())
      .describe(
        'Organization UUID allowed to call the zone mapping routes besides the instance operator (HYDRAOS_OPERATOR_ORG_ID). Empty string disables the org-id grant, leaving only the instance-operator designation.',
      ),
  })
  .describe('netris plugin settings.');

export type NetrisConfig = z.infer<typeof NetrisConfigSchema>;

export const NetrisErrorResponseSchema = z
  .object({ message: z.string().describe('What went wrong.') })
  .describe('Error body of a netris route.');

export const NetrisNetworkTypeSchema = z
  .enum(['ethernet', 'infiniband', 'roce'])
  .describe('East/west network type of a zone, in lower case.');
export type NetrisNetworkType = z.infer<typeof NetrisNetworkTypeSchema>;

export const SetZoneSiteRequestSchema = z
  .object({ netrisSiteId: z.number().int().positive().describe('Id of the Netris site the zone maps to.') })
  .describe('The Netris site to map a zone to.');

export const ZoneSiteSchema = z
  .object({
    zoneId: z.string().describe('Zone UUID.'),
    netrisSiteId: z.number().describe('Id of the Netris site the zone maps to.'),
    netrisSiteName: z.string().describe('Name Netris reports for that site.'),
  })
  .describe('The Netris site of a zone.');
export type ZoneSite = z.infer<typeof ZoneSiteSchema>;

export const SetZoneServerClusterTemplateRequestSchema = z
  .object({
    netrisTemplateId: z
      .number()
      .int()
      .positive()
      .describe('Id of the Netris server cluster template the zone uses for the network type.'),
  })
  .describe('The Netris server cluster template to map a zone and network type to.');

export const ZoneServerClusterTemplateSchema = z
  .object({
    zoneId: z.string().describe('Zone UUID.'),
    networkType: NetrisNetworkTypeSchema,
    netrisTemplateId: z.number().describe('Id of the Netris server cluster template mapped to the zone and type.'),
    netrisTemplateName: z.string().describe('Name Netris reports for that template.'),
  })
  .describe('The Netris server cluster template of a zone for one network type.');
export type ZoneServerClusterTemplate = z.infer<typeof ZoneServerClusterTemplateSchema>;

export const NetrisZoneMappingSchema = z
  .object({
    zoneId: z.string().describe('Zone UUID.'),
    zoneName: z.string().describe('Name of the zone.'),
    netrisSiteId: z
      .number()
      .nullable()
      .describe('Id of the mapped Netris site, or null until the zone is mapped or first resolves its site by name.'),
    serverClusterTemplates: z
      .array(
        z
          .object({
            networkType: z.string().describe('East/west network type the template is used for, in lower case.'),
            netrisTemplateId: z.number().describe('Id of the mapped Netris server cluster template.'),
          })
          .describe('One mapped server cluster template.'),
      )
      .describe('The server cluster template mapped for each network type; a type with no entry resolves by name.'),
  })
  .describe('The Netris mappings of one zone.');

export const NetrisZoneMappingListSchema = z
  .object({ zones: z.array(NetrisZoneMappingSchema).describe('Every active zone, by name.') })
  .describe('The Netris mappings of every active zone.');
export type NetrisZoneMappingList = z.infer<typeof NetrisZoneMappingListSchema>;
