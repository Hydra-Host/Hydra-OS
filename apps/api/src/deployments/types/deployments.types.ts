import {
  INSTALL_JOB_TYPES,
  type ReprovisionDeploymentRequest,
  type ReprovisionDiskLayout,
  type UpdateDeploymentRequest,
} from '@repo/api-client';
import {
  DeploymentType,
  Device,
  Interface,
  IpAddress,
  JobType,
  Organization,
  Prisma,
  ReservationInvite,
  Server,
  ServersInReservationInvite,
} from '@repo/database';
import {
  devicePrimaryIpsInclude,
  deviceZoneSelect,
  hardwareSummaryInclude,
  withoutPrimaryIpSlots,
} from '@repo/device-domain';

export type UpdateDeploymentRecordDTO = UpdateDeploymentRequest;

export type ReprovisionDeploymentInput = Required<
  Pick<ReprovisionDeploymentRequest, 'deploymentName' | 'operatingSystem' | 'sshKeyIds'>
> & {
  projectId?: string;
  diskLayouts: ReprovisionDiskLayout[];
} & Pick<
    ReprovisionDeploymentRequest,
    'cloudInit' | 'cloudInitTemplateId' | 'cloudInitTemplateName' | 'ipxeUrl' | 'customizations' | 'tee'
  >;

export type DeviceAggregate = Device & {
  supplier: Organization;
  interfaces: (Interface & { ipAddresses: IpAddress[] })[];
  server:
    | (Server & {
        serversInReservationInvite: (ServersInReservationInvite & {
          reservationInvite: ReservationInvite & {
            inviteeOrganization: Organization;
          };
        })[];
      })
    | null;
};

export type CreateDeploymentData = {
  nickname: string;
  customIpxeScript: boolean;
  sshKeyIds: string[];
  deviceId: string;
  reservationId?: string;
  baseLayerId: string;
  deployerId: string;
  customerId: string;
  type: DeploymentType;
  projectId?: string;
  diskEncryptionEnabled?: boolean;
  isInterruptible?: boolean;
  interruptibleNoticePeriod?: number | null;
};

export const ExportLogsJobTypeEnum = {
  Provision: JobType.Provision,
  Reprovision: JobType.Reprovision,
  Deprovision: JobType.Deprovision,
} as const;

export type ExportLogsJobType = (typeof ExportLogsJobTypeEnum)[keyof typeof ExportLogsJobTypeEnum];

// Customer-facing fields only: the internal reason never leaves the database for a tenant.
const customerMaintenanceWindowInclude = {
  where: { disabledAt: null },
  orderBy: { enabledAt: 'desc' as const },
  take: 1,
  select: { message: true, expectedEndAt: true },
};

const deploymentServerInclude = () =>
  ({
    device: {
      include: {
        supplier: true,
        maintenance: customerMaintenanceWindowInclude,
        zone: {
          select: {
            ...deviceZoneSelect,
            layerBuildId: true,
            eastWestNetworkType: true,
            infinibandPartitionManager: true,
            region: { select: { name: true } },
            maintenanceRecords: customerMaintenanceWindowInclude,
          },
        },
        interfaces: {
          where: { deletedAt: null },
          include: {
            ipAddresses: {
              where: { deletedAt: null },
              include: { natOutside: { where: { deletedAt: null }, select: { address: true } } },
            },
          },
          orderBy: { name: 'asc' as const },
        },
        ...hardwareSummaryInclude,
        ...devicePrimaryIpsInclude,
      },
    },
    serversInReservationInvite: {
      where: {
        reservationInvite: {
          dateAccepted: null,
          dateDeleted: null,
          dateExpires: { gt: new Date() },
        },
      },
      include: {
        reservationInvite: {
          include: { inviteeOrganization: true },
        },
      },
    },
  }) satisfies Prisma.ServerInclude;

export const deploymentAggregateInclude = () =>
  ({
    deployer: true,
    server: { include: deploymentServerInclude() },
    baseLayer: true,
    rescueLayer: true,
    deploymentKeys: {
      include: {
        // Name-only select: the full User row would leak PII to org members (ts-rest does not strip it).
        sshKey: {
          include: { user: { select: { firstName: true, lastName: true } } },
        },
      },
    },
    lifecycleActions: {
      include: { user: true },
      orderBy: { performedAt: 'desc' as const },
    },
    lifecycleRequests: {
      include: { requestedBy: true },
      orderBy: { createdAt: 'desc' as const },
    },
    // Newest installs: deferred is awaiting approval or a fabric hold, an open row is in flight, the newest COMPLETED
    // row is lastProvision.
    lifecycleJobs: {
      where: { jobType: { in: [...INSTALL_JOB_TYPES] } },
      orderBy: { createdAt: 'desc' as const },
      take: 50,
      select: { id: true, jobType: true, phase: true, deferredBy: true, createdAt: true, updatedAt: true },
    },
    deploymentProject: true,
    deviceDiagnostics: { orderBy: { createdAt: 'desc' as const } },
    deploymentLayers: {
      select: {
        layer: {
          select: { slug: true, name: true, kind: true, layerGroup: { select: { slug: true, name: true } } },
        },
      },
    },
  }) satisfies Prisma.DeploymentInclude;

export type DeploymentAggregate = Prisma.DeploymentGetPayload<{
  include: ReturnType<typeof deploymentAggregateInclude>;
}>;

/** The list read's include: the device's primary-IP slots are filled afterwards in one batch (`attachDevicePrimaryIps`). */
export const deploymentListAggregateInclude = () => {
  const include = deploymentAggregateInclude();
  const server = include.server.include;
  return {
    ...include,
    server: { include: { ...server, device: { include: withoutPrimaryIpSlots(server.device.include) } } },
  } satisfies Prisma.DeploymentInclude;
};

export type DeploymentListAggregate = Prisma.DeploymentGetPayload<{
  include: ReturnType<typeof deploymentListAggregateInclude>;
}>;
