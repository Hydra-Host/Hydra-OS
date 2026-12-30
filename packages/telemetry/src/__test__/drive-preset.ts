import { once } from 'node:events';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { context } from '@opentelemetry/api';
import { getRPCMetadata } from '@opentelemetry/core';
import { startSdk, type TelemetryPreset } from '../sdk';

const loadPatched = createRequire(__filename);

export interface EmittedSpan {
  scope: string;
  kind: number;
  attributes: Record<string, string>;
}

export interface EmittedMetric {
  name: string;
  unit: string;
  type: 'gauge' | 'sum' | 'histogram';
  monotonic: boolean;
  labels: string[];
}

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: number | string };
}

interface OtlpPoints {
  isMonotonic?: boolean;
  dataPoints: { attributes?: OtlpAttribute[] }[];
}

interface OtlpMetric {
  name: string;
  unit: string;
  gauge?: OtlpPoints;
  sum?: OtlpPoints;
  histogram?: OtlpPoints;
}

interface OtlpBody {
  resourceSpans?: {
    scopeSpans: { scope: { name: string }; spans: { kind: number; attributes?: OtlpAttribute[] }[] }[];
  }[];
  resourceMetrics?: { scopeMetrics: { metrics: OtlpMetric[] }[] }[];
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return `http://127.0.0.1:${address.port}`;
}

function toMetric(metric: OtlpMetric): EmittedMetric {
  const type = metric.histogram ? 'histogram' : metric.sum ? 'sum' : 'gauge';
  const points = metric[type];
  const labels = (points?.dataPoints ?? []).flatMap((point) => (point.attributes ?? []).map(({ key }) => key));
  return {
    name: metric.name,
    unit: metric.unit,
    type,
    monotonic: points?.isMonotonic ?? false,
    labels: [...new Set(labels)],
  };
}

export async function drivePreset(
  preset: TelemetryPreset,
  pathWithQuery: string,
): Promise<{ spans: EmittedSpan[]; metrics: EmittedMetric[] }> {
  const received: OtlpBody[] = [];
  const createPlainServer = (listener: RequestListener): Server => loadPatched('node:http').createServer(listener);
  const sink = createPlainServer((request, response) => {
    void readBody(request).then((body) => {
      received.push(JSON.parse(body));
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  const sinkUrl = await listen(sink);

  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OTEL_')) delete process.env[key];
  }
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = sinkUrl;
  process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';

  const telemetry = startSdk({ serviceName: `test-${preset}`, exporter: 'otlp', preset });
  const http: typeof import('node:http') = loadPatched('node:http');
  const app = http.createServer((_request, response) => {
    const rpc = getRPCMetadata(context.active());
    if (rpc) rpc.route = '/callback';
    response.writeHead(404).end();
  });
  try {
    const appUrl = await listen(app);
    const [response]: IncomingMessage[] = await once(http.get(`${appUrl}${pathWithQuery}`, { agent: false }), 'response');
    response?.resume();
    await fetch(`${appUrl}${pathWithQuery}`);
    await sleep(100);
  } finally {
    await telemetry.shutdown();
    app.close();
    sink.close();
  }

  const spans = received
    .flatMap((body) => body.resourceSpans ?? [])
    .flatMap((resource) => resource.scopeSpans)
    .flatMap(({ scope, spans: scoped }) =>
      scoped.map((span) => ({
        scope: scope.name,
        kind: span.kind,
        attributes: Object.fromEntries(
          (span.attributes ?? []).map(({ key, value }) => [key, String(value.stringValue ?? value.intValue)]),
        ),
      })),
    );
  const metrics = received
    .flatMap((body) => body.resourceMetrics ?? [])
    .flatMap((resource) => resource.scopeMetrics)
    .flatMap((scope) => scope.metrics)
    .map(toMetric);
  return { spans, metrics };
}
