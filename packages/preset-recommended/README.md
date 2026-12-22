# @hydrahost/preset-recommended

The public base preset of the hydraos config. It names no plugins, so a hub that extends it enables
the same plugins as a hub that does not.

It grants five public plugins the capabilities their manifests declare. `webvm-terminal` gets the
CSP sources its terminal page needs. `netbird-zone-access` and `rediscloud-zone-acl` get `db:full`,
because each reads core tables such as zones and devices beside its own schema. `netris` gets
`db:full`, because it writes the IPAM rows of each customer VPC beside its own schema. `device-monitoring` gets
`db:full`, because it reads core tables such as devices and deployments to limit each metrics query to the devices the
caller can see. It is on by default; `HYDRAOS_PLUGIN_DEVICE_MONITORING_ENABLED=false` turns it off. A grant is not a
sandbox: a plugin runs in the hub process, and the grant only records that the operator accepted
what the plugin asks for. A hub that extends no preset must grant these items in its own config, or
disable the plugin, before it boots.

It also sets `management` to `config`. This turns on plugin management: the hub merges the database
layer, and the Plugins page can edit the enable state, settings, bindings, preferences and grants.
The value `full` stays valid and is reserved. It does the same as `config` in this release. An operator file that sets `"management": "off"` turns it off. `HYDRAOS_PLUGIN_MANAGEMENT=off` does
the same, and the variable wins over the presets and the operator file. See
[Database layer](../plugins-config/README.md#database-layer).

Extend it from an operator file:

```json
{ "extends": ["@hydrahost/preset-recommended"] }
```

The hub resolves the preset from `@hydrahost/plugins-config`, which lists this package as a
dependency. The package has no `hydraos` key, so plugin discovery skips it.
