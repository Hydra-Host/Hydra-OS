import { BadRequestException } from '@nestjs/common';
import { InvalidInfraScopeError, scopeOrganizationId, type InfraScope } from './infra-scope';

/** Empty for an operator scope, so spreading it into a `where` widens nothing a caller already filtered. A `where` that merges query filters must use `scopedAnd`. */
export type ScopeWhere<F extends string> = Partial<Record<F, string>>;

export function scopeWhere<F extends string>(scope: InfraScope, field: F): ScopeWhere<F> {
  const where: ScopeWhere<F> = {};
  const organizationId = scopeOrganizationId(scope);
  if (organizationId !== null) where[field] = organizationId;
  return where;
}

/** The pin sits in AND because a pagination merge lets a top-level key of the query filters replace a base one. */
export function scopedAnd<F extends string, W = never>(
  scope: InfraScope,
  field: F,
  ...filters: W[]
): { AND: Array<ScopeWhere<F> | W> } {
  return { AND: [scopeWhere(scope, field), ...filters] };
}

/** `requested` is the owner a caller asked for: only an operator may name one other than its own, and may name none. */
export function resolveCreateOwner(scope: InfraScope, requested?: string | null): string | null {
  const own = scopeOrganizationId(scope);
  if (own === null) return requested ?? null;
  assertTenantMayName(own, requested);
  return own;
}

/** Undefined means "leave unchanged": a tenant never changes the owner of a row, and an operator may move it or clear it. */
export function resolveUpdateOwner(scope: InfraScope, requested?: string | null): string | null | undefined {
  const own = scopeOrganizationId(scope);
  if (own === null) return requested;
  assertTenantMayName(own, requested);
  return undefined;
}

/** Pins the owner read with the row, so a concurrent move is not overwritten; refuses an owner the scope does not cover. */
export function compareAndSetWhere<F extends string>(
  scope: InfraScope,
  field: F,
  target: { id: string; owner: string | null },
): { id: string } & Partial<Record<F, string | null>> {
  const own = scopeOrganizationId(scope);
  if (own !== null && target.owner !== own) {
    throw new InvalidInfraScopeError('the row is not owned by the scope organization');
  }
  const where: Partial<Record<F, string | null>> = {};
  where[field] = target.owner;
  return { ...where, id: target.id };
}

function assertTenantMayName(own: string, requested: string | null | undefined): void {
  if (requested !== undefined && requested !== own) {
    throw new BadRequestException('Only an operator can set the organization of this record');
  }
}
