# @repo/dcim-domain

Explicit tenant/operator scope (`InfraScope`) and the where-builders and owner rules that apply it, for the DCIM entities a tenant can own. Every read and write takes the scope as its first argument; the package never reads the request context. See `docs/architecture/admin-domain-move.md` for how callers build the scope.

## Errors

The package throws two kinds of error, and a consumer maps each one itself:

- `BadRequestException` (400) from `resolveCreateOwner` and `resolveUpdateOwner`, when a tenant names an owner other than its own. It is already an HTTP exception.
- `InvalidInfraScopeError`, a plain `Error` with no HTTP status. It is thrown for a scope that is missing, forged (an operator scope not issued by `operatorScope()`), or has an empty organization id, and by `compareAndSetWhere` for a row the tenant scope does not cover.

A handler that lets `InvalidInfraScopeError` escape returns a 500. Map it to **403 Forbidden** deliberately: every cause means the caller may not act with the scope it presented, so the request fails closed. Reserve 500 for failures that are not this error.

- Catch it in the service that calls the domain, with `instanceof InvalidInfraScopeError`, and throw `ForbiddenException` with a fixed message. Do not forward `error.message` to the client: it can echo the offending scope.
- Log the original error with its stack, since a tenant scope that fails here usually points at a bug in how the caller built it.
- A failed `operatorScope(gate)` throws whatever the gate throws, not `InvalidInfraScopeError`, so the gate must throw its own `ForbiddenException`.

No package or plugin consumes `@repo/dcim-domain` yet, so the mapping lands with the first consumer, together with a spec that proves the 403.
