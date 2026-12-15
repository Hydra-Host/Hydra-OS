import { Prisma } from '@repo/database';

const SQL_ALIAS = /^[a-z_]+$/;

/** True, never NULL, when the prefix is a NAT prefix: role NAT, prefix role slug nat or nat-prefix, or the tag nat-prefix. */
export function isNatPrefixSql(prefixAlias: string, prefixRoleAlias: string): Prisma.Sql {
  if (!SQL_ALIAS.test(prefixAlias) || !SQL_ALIAS.test(prefixRoleAlias)) {
    throw new Error(`Invalid SQL alias: ${prefixAlias}, ${prefixRoleAlias}`);
  }
  const p = Prisma.raw(prefixAlias);
  const pr = Prisma.raw(prefixRoleAlias);
  return Prisma.sql`(
    ${p}.role IS NOT DISTINCT FROM 'NAT'
    OR coalesce(lower(${pr}.slug) IN ('nat', 'nat-prefix'), false)
    OR EXISTS (
      SELECT 1 FROM "TagAssignment" ta
      JOIN "Tag" t ON t.id = ta."tagId"
      WHERE ta."objectType" = 'PREFIX' AND ta."objectId" = ${p}.id AND lower(t.slug) = 'nat-prefix'
    )
  )`;
}
