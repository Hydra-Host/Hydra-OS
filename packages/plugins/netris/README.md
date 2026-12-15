# Netris plugin

Gives `vpcCapable` servers in `VPC` zones isolated east/west networking through a Netris controller. At provision time it allocates the private and public IPs, adds the NAT rule, and joins the server to the customer's Netris VNET and server cluster. At deprovision it reverses those steps and restores the server's default IP.

## Configuration

The plugin is off by default. Point it at the Netris controller and turn it on:

```dotenv
NETRIS_API_URL=https://netris.example.com
NETRIS_USERNAME=your-api-user
NETRIS_PASSWORD=your-api-password
HYDRAOS_PLUGIN_NETRIS_ENABLED=true
```

The plugin keeps its own tables in the `plugin_netris` schema and writes the hub's IPAM rows, so it needs the `db:full` grant. `@hydrahost/preset-recommended` grants it.

The plugin provides the `hydraos/sdn-provider/v1` contract. A `vpcCapable` server in a `VPC` zone provisions only when a plugin that provides this contract is enabled. Otherwise the provision fails before it reaches the bridge.

## Zone data

Each `VPC` zone needs two prefixes:

- the default-host pool: a zone prefix tagged with the global tag `default-host-primary`. A deprovision gives the server its default IP back from this pool;
- a prefix with the `nat` role, from which the public IPs come.

## Mapping a zone to its Netris site and templates

A zone finds its Netris site by the name `S-<uuidSuffix>` and its server cluster template by the name `<network type>-<uuidSuffix>`, then stores the id it found. For a zone whose site or template has another name, an operator stores the id before the zone's first provision:

| Route                                                                               | Purpose                                              |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `GET /api/v1/plugins/netris/zones`                                                  | Every active zone with its stored site and templates |
| `PUT /api/v1/plugins/netris/zones/:zoneId/site`                                     | Store the site: `{ "netrisSiteId": 61 }`             |
| `DELETE /api/v1/plugins/netris/zones/:zoneId/site`                                  | Go back to the name                                  |
| `PUT /api/v1/plugins/netris/zones/:zoneId/server-cluster-templates/:networkType`    | Store the template: `{ "netrisTemplateId": 7 }`      |
| `DELETE /api/v1/plugins/netris/zones/:zoneId/server-cluster-templates/:networkType` | Go back to the name                                  |

`networkType` is `ethernet`, `infiniband` or `roce`. The list needs the `netris:read` permission and the writes need `netris:manage-mappings`. Every route also needs an instance operator, or a member of the organization in `HYDRAOS_OPERATOR_ORG_ID`. A write rejects an id that Netris does not list, and a zone that already has a VPC cannot change or drop its site.
