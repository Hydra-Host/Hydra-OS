import { groupBy } from './group-by';

export type ZoneSupplierDeviceRow = {
  supplierId: string | null;
};

export type FindZoneSupplierDevices = (args: {
  where: { zoneId: string; deletedAt: null; supplierId: { not: null } };
  select: { supplierId: true };
  distinct: ['supplierId'];
}) => Promise<ZoneSupplierDeviceRow[]>;

export type ZoneSupplierMemberRow = {
  organizationId: string;
  user: { id: string };
};

export type FindZoneSupplierMembers = (args: {
  where: { organizationId: { in: string[] }; deletedAt: null; user: { kind: 'Human' } };
  select: { organizationId: true; user: { select: { id: true } } };
}) => Promise<ZoneSupplierMemberRow[]>;

export type ZoneSupplierAudience = {
  organizationId: string;
  userIds: string[];
};

export async function findZoneSupplierRecipients(
  zoneId: string,
  findDevices: FindZoneSupplierDevices,
  findMembers: FindZoneSupplierMembers,
): Promise<ZoneSupplierAudience[]> {
  const devices = await findDevices({
    where: { zoneId, deletedAt: null, supplierId: { not: null } },
    select: { supplierId: true },
    distinct: ['supplierId'],
  });
  const supplierIds = [...new Set(devices.flatMap((row) => (row.supplierId != null ? [row.supplierId] : [])))];
  if (supplierIds.length === 0) {
    return [];
  }

  const members = await findMembers({
    where: { organizationId: { in: supplierIds }, deletedAt: null, user: { kind: 'Human' } },
    select: { organizationId: true, user: { select: { id: true } } },
  });
  const membersByOrg = groupBy(members, (member) => member.organizationId);
  return supplierIds.flatMap((organizationId) => {
    const userIds = [...new Set((membersByOrg.get(organizationId) ?? []).map((member) => member.user.id))];
    return userIds.length > 0 ? [{ organizationId, userIds }] : [];
  });
}
