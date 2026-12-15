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

## Bundled Thanos

The Compose hub in `fixtures/docker-compose/hub` runs Thanos receive and Thanos query beside the hub, and its `.env.example` points `AIVEN_THANOS_BASE_URL` at the query service. Neither Thanos port is published. Bridges write metrics through the `metrics-write` proxy on port 19291, which checks basic auth against `METRICS_WRITE_USER` and `METRICS_WRITE_PASSWORD`. There is no default password: generate one with `openssl rand -hex 16`, and set the same pair as `METRICS_REMOTE_WRITE_USERNAME` and `METRICS_REMOTE_WRITE_PASSWORD` in each bridge's `.env`.

## Contracts

The plugin defines `device-monitoring/device-aliases/v1`, which other plugins provide to resolve a device alias in a query. It optionally uses `lender-device-associations/device-access/v1` to add the devices a lender organization can see.
