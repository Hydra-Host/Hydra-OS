# Hydra Connect

Hydra OS shares usage data with Hydra Host through this plugin, `@hydrahost/plugin-hydra-connect` (id `hydra-connect`).
It helps us fix bugs, guide the roadmap, and share aggregated market insights. You can opt out at any time. The
[privacy policy](https://hydrahost.com/legal/self-hosted-privacy-policy/) says how Hydra Host uses the data. This page says what the plugin sends and how to turn it off.

## Turn it off

| Setting                                      | Effect                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `HYDRA_CONNECT_ENABLED=false`                | Off. The plugin loads but never registers, heartbeats, polls or sends anything |
| `HYDRAOS_PLUGIN_HYDRA_CONNECT_ENABLED=false` | Not loaded. Its schema stays in the database as it was                         |
| `pnpm plugins:uninstall hydra-connect`       | Removed. Drops the `plugin_hydra_connect` schema                               |

The plugin page at `/plugins/hydra-connect` shows whether the hub is reporting, its install id, and when Hydra Host last accepted a heartbeat and an event. Viewing it needs the `hydra-connect:read` permission in the instance operator organization.

## What a hub sends

The plugin is on by default in every edition and reports to `https://connect.hydrahost.com`. On boot the hub logs
whether it is sending:

```
Hydra Connect: sending anonymous usage events to https://connect.hydrahost.com; HYDRA_CONNECT_ENABLED=false turns this off
Hydra Connect usage reporting is off (HYDRA_CONNECT_ENABLED=false)
```

While reporting is on, the web app shows instance operators a notice that links the privacy policy and this page. When
one operator clicks **Got it**, the notice is gone for every operator, and the hub event log records
`plugin.hydra-connect.usage-notice.dismiss` with who dismissed it and when. The installer prints the same notice before
the hub first starts.

Only the hub connects to Hydra Connect, over outbound HTTPS. Zone controllers and provisioned servers never do.

Each event carries the ids of what it concerns (job, device, deployment, organization, supplier, zone, cluster, plan)
and, for a device, its hardware. It never sends a name, an email, a user id, an IP or MAC address, a network key, a
contract price, or the text of an error. It sends hardware only with an event about that device, never a copy of the
inventory, and it does not link a hub to a Hydra Host organization.

| Request      | When                                                 | Body                                                                         |
| ------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| Register     | Once, on the first boot                              | `hydraosVersion`                                                             |
| Heartbeat    | Every minute, from one replica                       | `hydraosVersion`, the enabled plugins (name and version), and `sim`          |
| Events       | As each event fires, on the replica that saw it      | One usage event: the ids of what it concerns and, for a device, its hardware |
| Command poll | Continuously, from one replica (30-second long poll) | None. The hub asks for commands and acknowledges each one it has handled     |

`sim` is `true` only on a hub running with `LOCAL_SIMULATION_ENABLED=true`, so Hydra Host can leave test hubs out of usage numbers. Hydra Host keeps only the latest heartbeat: each one overwrites the hub's version, plugin list and `sim` flag, and no history is kept.

Registration returns an install id (`bi_…`) and an API key. The hub stores both in the plugin's own schema, `plugin_hydra_connect`, and sends the key as `x-api-key` on every later request. The key is never logged. The install id is random: it tells Hydra Host two events came from the same hub, not which hub that is.

### Delivery

The plugin sends each event to Hydra Connect as it fires, one event per request, from the replica that saw it. It stores nothing: an event Hydra Host does not accept, or cannot be reached for, is dropped and logged as a warning, and nothing is sent before the hub has registered. A hub with no outbound internet access therefore builds no backlog. The plugin reads no core table: core reads the device for it through `PLUGIN_DEVICE_FACTS` when it sends an event, and the plugin keeps only the fields the Hydra Connect device schema lists, and the heartbeat carries only the Hydra OS version, the enabled plugins and the `sim` flag.

## What Hydra Host can ask

Hydra Host can send the hub exactly one command:

| Command         | What the hub does                                                                      |
| --------------- | -------------------------------------------------------------------------------------- |
| `update_notice` | Logs and stores that a newer Hydra OS release is out, and shows it. It updates nothing |

Any other command is acknowledged as unsupported and ignored. Hydra Host cannot run jobs, change inventory or reach devices.

## Configuration

| Variable                | Default                         | Effect                            |
| ----------------------- | ------------------------------- | --------------------------------- |
| `HYDRA_CONNECT_URL`     | `https://connect.hydrahost.com` | Hydra Connect server URL.         |
| `HYDRA_CONNECT_ENABLED` | `true`                          | `false` turns usage reporting off |

Each variable is the default of a plugin setting (`url`, `enabled`), so the operator file or `HYDRAOS_PLUGIN_HYDRA_CONNECT_SETTINGS` can set the same values. A malformed URL fails boot. Hydra Host being unreachable never does: registration retries with backoff, and a failed heartbeat waits for the next minute.

## How it works

- `backend/usage-events.ts` maps every hub event on `PLUGIN_EVENT_BUS` to a handful of hand-picked,
  non-identifying properties. It is typed over the whole event map, so a new core event fails the build until
  it is decided there. `usage-events.spec.ts` also fails when core declares an event the map does not cover,
  and when any id, name, email, address, price or error text from a payload reaches the properties.
- `UsageEventSender` sends each event as it fires, one per request, as a CloudEvent typed with the bus event name, with
  `source: hydraos://<install id>`. It keeps no outbox: an event Hydra Connect refuses or never receives is dropped and
  logged, and events before registration are dropped.
- `ConnectorService` logs one line on boot saying whether usage events are being sent and where, and how to turn
  them off; the "What a hub sends" section above quotes both lines, so change them together. It registers once (the install id is the
  registration's instance id) and heartbeats every minute with the Hydra OS version, the enabled plugin ids and the
  sim flag.
- `CommandPollerService` takes `update_notice`; any other command type is acknowledged as unsupported.

The plugin reads no core table and installs no trigger on one. It has no `dataAccess`, so the hub gives it
`PLUGIN_SCHEMA_DB` (its own schema) and no grant; `hydra-connect.module.spec.ts` fails if a provider injects the full
client.

## Tests

- `pnpm test`: unit specs.
- `DATABASE_URL=... pnpm test:int`: the migration (no core trigger) and the instance row against Postgres with the
  plugin migrated (the core Prisma schema must be applied first).
