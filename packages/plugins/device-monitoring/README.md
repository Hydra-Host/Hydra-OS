# Device monitoring plugin

Adds device metrics to Hydra OS: the Metrics tabs in the app, and a Prometheus-compatible query proxy that Grafana datasources can use. The hub sends every query to a Thanos or Prometheus query API on the server side and limits it to the devices the caller can see, so the query credentials never reach the browser.

## Configuration

Point the plugin at a Thanos or Prometheus query API:

```dotenv
AIVEN_THANOS_BASE_URL=http://thanos-query:10902/api/v1
AIVEN_THANOS_USERNAME=
AIVEN_THANOS_PASSWORD=
```

Set `AIVEN_THANOS_USERNAME` and `AIVEN_THANOS_PASSWORD` when the query API needs basic auth. Leave them empty for the bundled Thanos.

The plugin is on by default. When `AIVEN_THANOS_BASE_URL` is empty, the hub still boots and the plugin's metrics routes answer HTTP 503. Set `HYDRAOS_PLUGIN_DEVICE_MONITORING_ENABLED=false` to keep the plugin off.

## Grafana access

A Grafana datasource sends an API key in the `X-API-KEY` header. The key must hold the `device:read` permission: a key without it gets HTTP 403 from the proxy, from the device lists and from the per-device and per-deployment metric reads.

## Live GPU power alert

Every minute, one hub replica reads `bmc_chassis_power_watts` from the query API. A device raises an alert when it boots the live image, the lowest BMC power sample of the last `liveGpuPowerAlertMinutes` minutes is above its threshold, and no GPU validation or benchmark run is open on it or ended inside that window. A device boots the live image when no open deployment boots its installed OS off disk: an inventory host, a failed or running provision, and rescue mode all count. The alert goes to the members of the device's supplier organization, in the app and by email, at most once an hour per device. It never powers anything off. The check runs only when the query API is configured: with `AIVEN_THANOS_BASE_URL` empty, nothing is queried and no alert is raised.

The power reading comes from the BMC, so root on the host cannot hide it. A device's threshold is `liveGpuPowerAlertGpuFactor` times the summed rated power of its GPUs, read from the hub's GPU inventory and the rated-power table. An 8x B300 host gets 0.5 × 8 × 1100 W = 4400 W. A per device model override replaces the computed threshold. A device with no GPU inventory, or with a GPU model missing from the table, gets no threshold and never raises this alert; the hub logs one warning a day for it that names the model. Set these in the plugin settings:

| Setting                         | Default        | Meaning                                                                                      |
| ------------------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| `liveGpuPowerAlertGpuFactor`    | `0.5`          | Share of the summed rated GPU power that the chassis power must exceed                       |
| `liveGpuPowerAlertGpuWatts`     | built-in table | Rated watts per exact `Gpu.model` string, merged over the built-in table (`RATED_GPU_WATTS`) |
| `liveGpuPowerAlertWattsByModel` | `{}`           | Threshold in watts per device model slug; it replaces the computed threshold                 |
| `liveGpuPowerAlertMinutes`      | `10`           | Minutes every sample must stay above the threshold (1-60)                                    |

A BMC that only answers IPMI reports no `bmc_chassis_power_watts`, so its device never raises this alert.

## Bundled Thanos

The Compose hub in `fixtures/docker-compose/hub` runs Thanos receive and Thanos query beside the hub, and its `.env.example` points `AIVEN_THANOS_BASE_URL` at the query service. Neither Thanos port is published. Bridges write metrics through the `metrics-write` proxy on port 19291, which checks basic auth against `METRICS_WRITE_USER` and `METRICS_WRITE_PASSWORD`. There is no default password: generate one with `openssl rand -hex 16`, and set the same pair as `METRICS_REMOTE_WRITE_USERNAME` and `METRICS_REMOTE_WRITE_PASSWORD` in each bridge's `.env`.

## Contracts

The plugin defines `device-monitoring/device-aliases/v1`, which other plugins provide to resolve a device alias in a query. It optionally uses `lender-device-associations/device-access/v1` to add the devices a lender organization can see.
