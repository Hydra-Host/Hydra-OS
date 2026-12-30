# Hub API (`apps/api`)

The HydraOS hub: the NestJS API that also serves the web app in production. For the full local stack, see the root [README](../../README.md).

## Running it on its own

```bash
pnpm --filter api dev
```

The API listens on `:3000` by default (`HUB_PORT`). Build the workspace packages first (`pnpm build`) before you build or test this app on its own.

`dev` runs `packages/typescript-config/swc-dev.mjs`: swc compiles `src` into `dist` and watches it, and the hub restarts after each compiled change. It does not type-check: run `pnpm --filter api typecheck`. `build` runs the swc CLI with the options in `swc-cli.json`. That file holds three compiler options that are not in `.swcrc`, because the Vitest transform reads `.swcrc`.

## Deployment: trusted proxy & client IP

Better Auth's rate limiter (per-IP brute-force throttles on `/sign-in/email`,
`/sign-up/request-code`, `/sign-up/complete`, `/forget-password`, `/request-password-reset`) keys on the
resolved client IP. The auth controller always stamps Express `req.ip` into an
internal, server-set header and keys the limiter solely on that value, so the
limiter never reads a client-controllable header (`x-forwarded-for`,
`cf-connecting-ip`) directly. `req.ip` is resolved by Express `trust proxy`,
which honours the configured hop count — eliminating both the leftmost-XFF and
the spoofable-`cf-connecting-ip` bypasses.

- **`TRUST_PROXY`** (unset by default): Express `trust proxy` value — an integer
  for N trusted hops (use `1` for a single proxy), or an address/preset (e.g.
  `loopback`, a CIDR list). `true` is accepted but means _trust every hop_: it
  makes `req.ip` the left-most `X-Forwarded-For` entry, which any client can
  forge, so do not use it in production. It MUST match the real number of trusted reverse
  proxies in front of the API so `req.ip` resolves to the genuine client and not
  an attacker-appended `x-forwarded-for` entry.
- When `TRUST_PROXY` is **unset**, `req.ip` is the non-spoofable peer address, so
  a bare/exposed deployment cannot inherit any bypass.

**Operational requirements:**

- Set `TRUST_PROXY` to the exact hop count of trusted proxies. Too high lets a
  client prepend a forged `x-forwarded-for` entry that Express then trusts.
- Behind **Cloudflare**, set `TRUST_PROXY` to the hop count so `req.ip` resolves
  from the `x-forwarded-for` chain Cloudflare appends. The app does not read
  `cf-connecting-ip`; do not rely on it for rate-limit keying.

## Staff hostname

`STAFF_BASE_URL` names a second hostname of the hub for staff, such as
`https://staff.example.com`. With no value the hub has no staff hostname. The value
must be an `http` or `https` URL with a scheme and a host only, and the host must
be one DNS hostname or one IP literal with no wildcard and no trailing dot. It
needs `BASE_URL` and the scheme of `BASE_URL`, and its hostname must differ from
the hostname of `BASE_URL` and of `WEB_BASE_URL`: another port is not enough. A
bad value stops the boot.

- **The hub compares the `Host` header and reads no forwarded header**
  (`src/common/staff-host.ts`). The proxy in front of the hub must route by `Host`
  and must send that header on unchanged, and the hub port must not be public. A
  client that reaches the hub port directly can send any `Host` header.
- **A session is valid only on the hostname that created it.** Each session row
  holds the hostname of the request that created it, and the identity guard
  refuses the session on the other hostname.
- **The staff hostname refuses each request of another origin**
  (`src/common/staff-host-isolation.ts`). An `Origin` header that is not the staff
  origin gets 403, and so does a same-site or cross-site request with no `Origin`
  that is not a `GET` or `HEAD` navigation. The CORS answer names the origin of
  the hostname of the request.
- **The staff hostname gets a content policy from `staffCsp` sources only**
  (`src/common/content-security-policy.ts`). No `csp` source and no document
  source of a plugin applies there. The policy is on each path, the API docs
  paths included, so the ReDoc pages render on the customer hostname only. The
  Swagger pages load each asset from the hub and render on both.
- **Each identity provider needs the callback URL of each hostname**:
  `https://<hostname>/api/v1/auth/sso/callback`.

## Zone Redis credential key

The hub stores a zone's Redis credential in the zone setup record, encrypted with `ZONE_REDIS_CREDENTIAL_KEY` (base64 of 32 random bytes, `openssl rand -base64 32`). This is the only zone key the hub holds. It opens the three `redis*Encrypted` columns and nothing else. The hub does not need, and must not get, the key for the other zone setup secrets.

The hub stores the credential only when `ZONE_BRIDGE_SETUP_ENABLED=true` and the key is set. If either is missing, the hub boots and keeps the credential only in the plugin ledger, with a warning in the log. A key that is set but not valid base64 of 32 bytes stops the boot. A spec fails if any file in this app names another zone key.

## API Documentation

This app uses ts-rest + `@ts-rest/open-api` to generate OpenAPI docs from the shared API contract.

### Generate docs without starting the server

```bash
pnpm --filter api docs:generate
```

This command runs `src/scripts/openapi/generate-openapi.ts` and writes:

- `openapi/public.json`
- `openapi/index.html`

### Runtime docs routes

When the API server is running, interactive docs are available at:

- Swagger UI: `http://localhost:3000/api/swagger`
- ReDoc: `http://localhost:3000/api/redoc`

Runtime route registration is handled by `src/common/docs-setup.ts`, keeping `src/main.ts` focused on app bootstrap.

## Firewall planner configuration

The firewall planner (`src/devices/firewall/`) generates UFW rule-sets for managed devices.
One env var controls which source CIDRs are always allowed inbound on non-zone-controller devices (e.g. for SSH from your operations network):

### `HYDRA_DATACENTER_SUBNETS`

Comma-separated list of IPv4 or IPv6 CIDRs that are allowed to reach every managed device.
Leave unset (default) to disable the blanket allow — suitable for most self-hosters.

This variable no longer opens SSH on zone controllers. A zone controller takes SSH 22 on the NetBird overlay (`wt0`) only, like the immutable image; the planner denies SSH from every zone controller prefix and every datacenter subnet, ahead of their blanket allows. Datacenter subnets keep their blanket allow on zone controllers for every port except 22.

**Accepted format:**

- Each entry must be a valid CIDR in `address/prefix-length` form (`203.0.113.0/24`, `2001:db8::/32`).
- Bare IP addresses without a prefix length (e.g. `203.0.113.5`) are **not** accepted; use `203.0.113.5/32`.
- IPv4 entries must have a prefix length of at least `/8`; IPv6 at least `/16`. Entries that are too broad are rejected to prevent accidentally opening the host to large swaths of the internet.
- Invalid entries are **dropped at startup** with a warning that names the entry index (not the value). No entry is accepted silently.

**Example:**

```
HYDRA_DATACENTER_SUBNETS=203.0.113.0/24,2001:db8::/48
```
