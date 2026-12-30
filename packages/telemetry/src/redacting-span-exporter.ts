import type { Attributes, AttributeValue } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

const REDACTED = 'REDACTED';

const LIBRARY_DEFAULT_REDACTED_QUERY_PARAMS = [
  'sig',
  'Signature',
  'AWSAccessKeyId',
  'X-Goog-Signature',
  'X-Amz-Signature',
  'X-Amz-Credential',
  'X-Amz-Security-Token',
];

export const REDACTED_QUERY_PARAMS = [
  ...LIBRARY_DEFAULT_REDACTED_QUERY_PARAMS,
  'code',
  'state',
  'token',
  'access_token',
  'sessionToken',
  'secret',
  'api_key',
  'apiKey',
];

const NAMES = REDACTED_QUERY_PARAMS.join('|');
const QUERY_PARAM = new RegExp(`([?&](?:${NAMES})=)[^&#\\s"'<>]+`, 'gi');
const LEADING_QUERY_PARAM = new RegExp(`^((?:${NAMES})=)[^&#\\s"'<>]+`, 'i');
const ENCODED_QUERY_PARAM = new RegExp(`(%(?:3F|26)(?:${NAMES})%3D)(?:(?!%26|%23)[^&#\\s"'<>])+`, 'gi');
const RESET_PASSWORD_TOKEN = /(\/reset-password\/)[^/?#\s"'<>]+/gi;

export function redactUrls(text: string): string {
  return text
    .replace(QUERY_PARAM, `$1${REDACTED}`)
    .replace(ENCODED_QUERY_PARAM, `$1${REDACTED}`)
    .replace(RESET_PASSWORD_TOKEN, `$1${REDACTED}`);
}

function redactValue(key: string, value: AttributeValue): AttributeValue {
  if (typeof value === 'string') {
    return redactUrls(key === 'url.query' ? value.replace(LEADING_QUERY_PARAM, `$1${REDACTED}`) : value);
  }
  if (Array.isArray(value) && value.some((item) => typeof item === 'string')) {
    return value.map((item) => (typeof item === 'string' ? redactUrls(item) : null));
  }
  return value;
}

function redactAttributes(attributes: Attributes): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) attributes[key] = redactValue(key, value);
  }
}

export class RedactingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    for (const span of spans) {
      redactAttributes(span.attributes);
      for (const event of span.events) if (event.attributes) redactAttributes(event.attributes);
      if (span.status.message) span.status.message = redactUrls(span.status.message);
    }
    this.inner.export(spans, resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush ? this.inner.forceFlush() : Promise.resolve();
  }
}
