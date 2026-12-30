import { SpanStatusCode } from '@opentelemetry/api';
import { DEFAULT_QUERY_STRINGS_TO_REDACT } from '@opentelemetry/instrumentation-http/build/src/internal-types';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { REDACTED_QUERY_PARAMS, RedactingSpanExporter, redactUrls } from '../redacting-span-exporter';

it('covers every default of the HTTP instrumentation, the login params and the API key params', () => {
  expect(REDACTED_QUERY_PARAMS).toEqual(
    expect.arrayContaining([...DEFAULT_QUERY_STRINGS_TO_REDACT, 'code', 'state', 'token', 'access_token', 'apiKey']),
  );
});

describe('redactUrls', () => {
  it.each([
    ['/cb?code=abc&page=2', '/cb?code=REDACTED&page=2'],
    ['https://h/cb?page=2&state=a%26b#top', 'https://h/cb?page=2&state=REDACTED#top'],
    ['/login?next=%2Fcb%3Ftoken%3Dabc%26page%3D2&x=1', '/login?next=%2Fcb%3Ftoken%3DREDACTED%26page%3D2&x=1'],
    ['/login?next=%2Fcb%3Fpage%3D2%26code%3Dabc', '/login?next=%2Fcb%3Fpage%3D2%26code%3DREDACTED'],
    ['/api/auth/reset-password/abc?callbackURL=%2F', '/api/auth/reset-password/REDACTED?callbackURL=%2F'],
    ['GET "https://h/x?TOKEN=abc" failed', 'GET "https://h/x?TOKEN=REDACTED" failed'],
  ])('redacts %s', (input, output) => {
    expect(redactUrls(input)).toBe(output);
  });

  it.each(['/x?zipcode=12345&statement=1', '/x?code=&page=2', 'select code from t where state = $1', '/reset-password'])(
    'keeps %s',
    (text) => {
      expect(redactUrls(text)).toBe(text);
    },
  );
});

it('redacts the attributes, events and status of a span and keeps values that are not text', () => {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(new RedactingSpanExporter(memory))],
  });
  const span = provider.getTracer('test').startSpan('request', {
    attributes: { 'url.query': 'code=abc&page=2', 'code.line': 7, tags: ['/a?token=abc', 'plain'], ports: [1, 2] },
  });
  span.recordException(new Error('fetch /b?token=abc failed'));
  span.setStatus({ code: SpanStatusCode.ERROR, message: 'fetch /b?token=abc failed' });
  span.end();

  const [exported] = memory.getFinishedSpans();
  expect(exported?.attributes).toEqual({
    'url.query': 'code=REDACTED&page=2',
    'code.line': 7,
    tags: ['/a?token=REDACTED', 'plain'],
    ports: [1, 2],
  });
  expect(exported?.status.message).toBe('fetch /b?token=REDACTED failed');
  expect(exported?.events[0]?.attributes?.['exception.message']).toBe('fetch /b?token=REDACTED failed');
  expect(JSON.stringify(exported?.events)).not.toContain('abc');
});
