export interface TenantScope {
  readonly kind: 'tenant';
  readonly organizationId: string;
}

export class InvalidInfraScopeError extends Error {
  constructor(detail: string) {
    super(`Invalid infra scope: ${detail}`);
    this.name = 'InvalidInfraScopeError';
  }
}

const ISSUE_TOKEN = Symbol('operator-scope-issue');

/** The `#` field makes the type nominal: a `{ kind: 'operator' }` literal does not compile and `isOperatorScope` rejects it at run time. */
class OperatorScopeImpl {
  readonly kind = 'operator';
  readonly #issuedByGate = true;

  constructor(token: symbol) {
    if (token !== ISSUE_TOKEN) {
      throw new InvalidInfraScopeError('an operator scope must come from operatorScope()');
    }
  }

  static has(value: unknown): value is OperatorScopeImpl {
    return typeof value === 'object' && value !== null && #issuedByGate in value;
  }
}

export type OperatorScope = OperatorScopeImpl;

export type InfraScope = TenantScope | OperatorScope;

/** The caller takes `organizationId` from its own identity; the domain never reads request context. */
export function tenantScope(organizationId: string): TenantScope {
  if (typeof organizationId !== 'string' || organizationId.length === 0) {
    throw new InvalidInfraScopeError('a tenant scope needs a non-empty organization id');
  }
  return Object.freeze({ kind: 'tenant', organizationId });
}

/** `gate` runs first and throws to refuse (the audience check plus the permission check); no gate, no scope. */
export function operatorScope(gate: () => void): OperatorScope {
  gate();
  return new OperatorScopeImpl(ISSUE_TOKEN);
}

export function isOperatorScope(value: unknown): value is OperatorScope {
  return OperatorScopeImpl.has(value);
}

function assertNever(value: never): never {
  throw new InvalidInfraScopeError(`unhandled scope ${JSON.stringify(value)}`);
}

/** Every domain entry point resolves its filter here, so an unvalidated scope never reaches a query. */
export function scopeOrganizationId(scope: InfraScope): string | null {
  switch (scope?.kind) {
    case 'tenant':
      return tenantScope(scope.organizationId).organizationId;
    case 'operator':
      if (!isOperatorScope(scope)) {
        throw new InvalidInfraScopeError('an operator scope must come from operatorScope()');
      }
      return null;
    case undefined:
      throw new InvalidInfraScopeError('a scope is required');
    default:
      return assertNever(scope);
  }
}
