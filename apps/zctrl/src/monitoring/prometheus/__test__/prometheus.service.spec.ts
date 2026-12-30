import { describe, expect, it, vi } from 'vitest';

import { getErrorMessage } from '../../../common/error-utils';
import { ContextLogger } from '../../../logger/logger.service';
import {
  PrometheusMonitoringError,
  PrometheusMonitoringService,
  createPrometheusMonitoringService,
  parsePrometheusText,
  type DnsLookup,
  type PrometheusFetcher,
  type SelfAddressSource,
  type SnappyCompressor,
} from '../prometheus.service';
import type { PrometheusTargetPolicy } from '../prometheus-target-policy';
import { encodeVarint } from '../protobuf-utils';

const SCRAPE_TEXT = `# HELP up Was the last scrape successful.
# TYPE up gauge
up{job="x"} 1
node_load1 0.42
`;

const UFM_TEXT =
  'node_guid{hostname="UFM-1",node_guid="0x1111",port_guid="0xaaaa",' +
  'sys_image_guid="0xdead"} 1\n' +
  'node_guid{hostname="UFM-1",node_guid="0x0000000000000000",' +
  'port_guid="0x0000000000000000",sys_image_guid="0x0"} 1\n';

function countOccurrences(haystack: Buffer, needle: Buffer): number {
  let count = 0;
  let from = haystack.indexOf(needle);
  while (from !== -1) {
    count += 1;
    from = haystack.indexOf(needle, from + 1);
  }
  return count;
}

function makeFetcher(opts: {
  get?: (url: string, t: number) => Promise<{ status: number; text: () => Promise<string> }>;
  post?: (
    url: string,
    body: Uint8Array,
    headers: Record<string, string>,
    t: number,
  ) => Promise<{ status: number; text: () => Promise<string> }>;
}): PrometheusFetcher {
  return {
    get: opts.get ?? (async () => ({ status: 200, text: async () => '' })),
    post: opts.post ?? (async () => ({ status: 204, text: async () => '' })),
  };
}

const identitySnappy: SnappyCompressor = { compress: (input) => input };

function dnsTo(ip: string, family: 4 | 6 = 4): DnsLookup {
  return async () => [{ address: ip, family }];
}

const allowAllTargets: PrometheusTargetPolicy = { isAllowed: async () => true };

function build(
  fetcher: PrometheusFetcher | null,
  dns?: DnsLookup,
  snappy?: SnappyCompressor,
  logger?: ContextLogger,
  targetPolicy: PrometheusTargetPolicy = allowAllTargets,
  selfAddresses: SelfAddressSource = () => [],
): PrometheusMonitoringService {
  return createPrometheusMonitoringService(
    'test',
    logger,
    fetcher ?? undefined,
    snappy,
    dns,
    targetPolicy,
    selfAddresses,
  );
}

describe('scrapeMetrics', () => {
  it('happy path returns raw text', async () => {
    const calls: string[] = [];
    const fetcher = makeFetcher({
      get: async (url) => {
        calls.push(url);
        return { status: 200, text: async () => SCRAPE_TEXT };
      },
    });
    const svc = build(fetcher);
    const text = await svc.scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' });
    expect(text).toBe(SCRAPE_TEXT);
    expect(calls[0]).toBe('http://10.0.0.1:9100/metrics');
  });

  it('https + custom path in URL', async () => {
    const calls: string[] = [];
    const fetcher = makeFetcher({
      get: async (url) => {
        calls.push(url);
        return { status: 200, text: async () => 'ok' };
      },
    });
    const svc = build(fetcher);
    await svc.scrapeMetrics({
      targetIp: '10.1.2.3',
      port: 9443,
      metricsPath: '/probe',
      protocol: 'https',
    });
    expect(calls[0]).toBe('https://10.1.2.3:9443/probe');
  });

  it('404 raises PrometheusMonitoringError', async () => {
    const fetcher = makeFetcher({ get: async () => ({ status: 404, text: async () => 'not found' }) });
    await expect(
      build(fetcher).scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' }),
    ).rejects.toThrow(/HTTP 404/);
  });

  it('500 raises PrometheusMonitoringError', async () => {
    const fetcher = makeFetcher({ get: async () => ({ status: 500, text: async () => 'boom' }) });
    await expect(
      build(fetcher).scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' }),
    ).rejects.toThrow(/HTTP 500/);
  });

  it('keeps the body of a non-200 scrape answer out of the thrown message', async () => {
    const fetcher = makeFetcher({ get: async () => ({ status: 404, text: async () => 'distinctive-upstream-body' }) });
    const logger = new ContextLogger();
    const logged = vi.spyOn(logger, 'error').mockResolvedValue(undefined);
    const error = await build(fetcher, undefined, undefined, logger)
      .scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' })
      .catch((e: unknown) => e);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('HTTP 404: distinctive-upstream-body'), { jobId: 'test' });
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(getErrorMessage(error)).toMatch(/HTTP 404/);
    expect(getErrorMessage(error)).not.toContain('distinctive-upstream-body');
  });

  it('connection error is wrapped', async () => {
    const fetcher = makeFetcher({
      get: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    await expect(
      build(fetcher).scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' }),
    ).rejects.toThrow(/Connection error/);
  });

  it('empty body returns empty string', async () => {
    const fetcher = makeFetcher({ get: async () => ({ status: 200, text: async () => '' }) });
    expect(await build(fetcher).scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' })).toBe('');
  });

  it('wraps a failure while reading the scrape body as a PrometheusMonitoringError so the route answers 400 not 500', async () => {
    const fetcher = makeFetcher({
      get: async () => ({ status: 200, text: () => Promise.reject(new Error('kaboom')) }),
    });
    const error = await build(fetcher)
      .scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(error).toHaveProperty(
      'message',
      expect.stringMatching(/^Unexpected error scraping http:\/\/10\.0\.0\.1:9100\/metrics: kaboom/),
    );
  });

  it('wraps a failure while reading a non-200 error body as a PrometheusMonitoringError', async () => {
    const fetcher = makeFetcher({
      get: async () => ({ status: 502, text: () => Promise.reject(new Error('stream reset')) }),
    });
    const error = await build(fetcher)
      .scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(error).toHaveProperty('message', expect.stringMatching(/^Unexpected error scraping .*: stream reset/));
  });
});

describe('scrape target policy', () => {
  const scrapeOpts = { targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' };

  function countingFetcher(): { fetcher: PrometheusFetcher; get: ReturnType<typeof vi.fn> } {
    const get = vi.fn(async () => ({ status: 200, text: async () => SCRAPE_TEXT }));
    return { fetcher: makeFetcher({ get }), get };
  }

  it('refuses a target the policy refuses without any outgoing request', async () => {
    const { fetcher, get } = countingFetcher();
    const isAllowed = vi.fn(async () => false);
    const error = await build(fetcher, undefined, undefined, undefined, { isAllowed })
      .scrapeMetrics(scrapeOpts)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(error).toHaveProperty('message', 'target_ip is not a device address of this zone');
    expect(isAllowed).toHaveBeenCalledWith('10.0.0.1', 'test');
    expect(get).not.toHaveBeenCalled();
  });

  it('logs no scrape line for a refused target', async () => {
    const { fetcher } = countingFetcher();
    const info = vi.fn(async () => undefined);
    const logger = Object.assign(new ContextLogger(), { info });
    const svc = new PrometheusMonitoringService(logger, fetcher, undefined, undefined, { isAllowed: async () => false });
    await expect(svc.scrapeMetrics(scrapeOpts)).rejects.toThrow('target_ip is not a device address of this zone');
    expect(info).not.toHaveBeenCalled();
  });

  it('fetches a target the policy allows', async () => {
    const { fetcher, get } = countingFetcher();
    await expect(build(fetcher).scrapeMetrics(scrapeOpts)).resolves.toBe(SCRAPE_TEXT);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('refuses every target when no policy is bound', async () => {
    const { fetcher, get } = countingFetcher();
    const svc = new PrometheusMonitoringService(new ContextLogger(), fetcher);
    await expect(svc.scrapeMetrics(scrapeOpts)).rejects.toThrow('target_ip is not a device address of this zone');
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses a scrape and push for a refused target before any request', async () => {
    const { fetcher, get } = countingFetcher();
    const post = vi.fn(async () => ({ status: 204, text: async () => '' }));
    const svc = build({ ...fetcher, post }, dnsTo('8.8.8.8'), identitySnappy, undefined, {
      isAllowed: async () => false,
    });
    await expect(
      svc.scrapeAndPush({
        ...scrapeOpts,
        protocol: 'http',
        timeout: 5,
        remoteWriteUrl: 'https://thanos.example.com/api/v1/receive',
      }),
    ).rejects.toThrow('target_ip is not a device address of this zone');
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('parsePrometheusText drop filters', () => {
  it('drops only the zero-guid UFM series so placeholder ports never reach Thanos', () => {
    const result = parsePrometheusText(UFM_TEXT, {
      dropSeriesWhere: [{ label: 'node_guid', value: '0x0000000000000000' }],
    });
    expect(result).toHaveLength(1);
    expect(result[0].labels.node_guid).toBe('0x1111');
  });

  it('keeps every series when no drop condition matches', () => {
    const result = parsePrometheusText(UFM_TEXT, {
      dropSeriesWhere: [{ label: 'node_guid', value: '0xdoesnotexist' }],
    });
    expect(result).toHaveLength(2);
  });

  it('drops a series when any one drop condition matches', () => {
    const result = parsePrometheusText(UFM_TEXT, {
      dropSeriesWhere: [
        { label: 'node_guid', value: '0xnomatch' },
        { label: 'port_guid', value: '0x0000000000000000' },
      ],
    });
    expect(result).toHaveLength(1);
    expect(result[0].labels.port_guid).toBe('0xaaaa');
  });

  it('strips a dropped label from every series and keeps the rest', () => {
    const result = parsePrometheusText(UFM_TEXT, { dropLabels: ['sys_image_guid'] });
    expect(result).toHaveLength(2);
    for (const s of result) {
      expect(s.labels).not.toHaveProperty('sys_image_guid');
      expect(s.labels).toHaveProperty('node_guid');
    }
  });

  it('never strips __name__ even when asked, while still stripping hostname', () => {
    const result = parsePrometheusText(UFM_TEXT, { dropLabels: ['__name__', 'hostname'] });
    expect(result).toHaveLength(2);
    for (const s of result) {
      expect(s.labels.__name__).toBe('node_guid');
      expect(s.name).toBe('node_guid');
      expect(s.labels).not.toHaveProperty('hostname');
    }
  });

  it('applies drop_series_where after the cross-metric filter', () => {
    const text =
      'logical_state{hostname="UFM-1",node_description="sw1",port="1",node_guid="0xaaa"} 4\n' +
      'logical_state{hostname="UFM-1",node_description="sw1",port="2",node_guid="0x0000000000000000"} 4\n' +
      'logical_state{hostname="UFM-1",node_description="sw1",port="3",node_guid="0xccc"} 1\n';
    const result = parsePrometheusText(text, {
      filterMetric: 'logical_state',
      filterValue: 4,
      filterLabels: ['node_description', 'port'],
      dropSeriesWhere: [{ label: 'node_guid', value: '0x0000000000000000' }],
    });
    expect(result).toHaveLength(1);
    expect(result[0].labels.port).toBe('1');
  });

  it('returns the full result unchanged when no drop params are given', () => {
    const result = parsePrometheusText(UFM_TEXT);
    expect(result).toHaveLength(2);
    expect(result.every((s) => 'sys_image_guid' in s.labels)).toBe(true);
  });

  it('evaluates drop_series_where before drop_labels strips the matched label', () => {
    const result = parsePrometheusText(UFM_TEXT, {
      dropSeriesWhere: [{ label: 'sys_image_guid', value: '0x0' }],
      dropLabels: ['sys_image_guid'],
    });
    expect(result).toHaveLength(1);
    expect(result[0].labels.node_guid).toBe('0x1111');
    expect(result[0].labels).not.toHaveProperty('sys_image_guid');
  });
});

describe('verifyRemoteWriteTarget SSRF guard', () => {
  it.each<[string, 4 | 6, string]>([
    ['127.0.0.1', 4, 'loopback ipv4'],
    ['::1', 6, 'loopback ipv6'],
    ['10.5.6.7', 4, 'rfc1918 /8'],
    ['192.168.1.10', 4, 'rfc1918 192.168'],
    ['172.20.0.1', 4, 'rfc1918 172.16'],
    ['169.254.169.254', 4, 'link-local ipv4'],
    ['fe80::1', 6, 'link-local ipv6'],
    ['240.0.0.1', 4, 'reserved'],
  ])('rejects %s (%s)', async (ip, family) => {
    const svc = build(null, dnsTo(ip, family));
    await expect(svc.verifyRemoteWriteTarget('https://x.example/api/v1/write')).rejects.toThrow(/private\/reserved/);
  });

  it('public ipv4 passes', async () => {
    const svc = build(null, dnsTo('8.8.8.8'));
    await expect(svc.verifyRemoteWriteTarget('https://thanos.example/api/v1/write')).resolves.toBeUndefined();
  });

  it('ipv4-mapped ipv6 private rejected after unwrap', async () => {
    const svc = build(null, dnsTo('::ffff:10.0.0.1', 6));
    await expect(svc.verifyRemoteWriteTarget('https://x.example/api/v1/write')).rejects.toThrow(/private\/reserved/);
  });

  it('dns failure raises with "Cannot resolve"', async () => {
    const svc = build(null, async () => {
      throw new Error('Name or service not known');
    });
    await expect(svc.verifyRemoteWriteTarget('https://nope.invalid/api/v1/write')).rejects.toThrow(/Cannot resolve/);
  });

  it('url without hostname is a no-op (no dns call)', async () => {
    const dns = vi.fn(dnsTo('8.8.8.8'));
    const svc = build(null, dns);
    await svc.verifyRemoteWriteTarget('not-a-url');
    expect(dns).not.toHaveBeenCalled();
  });

  it('multiple resolved ips - any private rejects', async () => {
    const svc = build(null, async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await expect(svc.verifyRemoteWriteTarget('https://mixed.example/api/v1/write')).rejects.toThrow(
      /private\/reserved/,
    );
  });
});

describe('scrapeAndPush', () => {
  it('happy path pushes and reports success', async () => {
    const posted: Array<{ url: string; headers: Record<string, string>; body: Uint8Array }> = [];
    let scrapeCalls = 0;
    const fetcher: PrometheusFetcher = {
      get: async () => {
        scrapeCalls += 1;
        return { status: 200, text: async () => SCRAPE_TEXT };
      },
      post: async (url, body, headers) => {
        posted.push({ url, headers, body });
        return { status: 204, text: async () => '' };
      },
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    const result = await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
      hostName: 'SW-42',
    });
    expect(result.result).toBe('success');
    expect(result.metrics_pushed).toBe(2);
    expect(result.host_name).toBe('SW-42');
    expect(scrapeCalls).toBe(1);
    expect(posted.length).toBe(1);
    expect(posted[0].url).toBe('https://thanos.example/api/v1/write');
    expect(posted[0].headers['Content-Type']).toBe('application/x-protobuf');
    expect(posted[0].headers['Content-Encoding']).toBe('snappy');
    expect(posted[0].headers['X-Prometheus-Remote-Write-Version']).toBe('0.1.0');
    expect('Authorization' in posted[0].headers).toBe(false);
  });

  it('basic auth header when creds provided', async () => {
    const posted: Array<{ headers: Record<string, string> }> = [];
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
      post: async (_url, _body, headers) => {
        posted.push({ headers });
        return { status: 200, text: async () => '' };
      },
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
      remoteWriteUsername: 'alice',
      remoteWritePassword: 's3cret',
    });
    expect(posted[0].headers.Authorization).toBe('Basic YWxpY2U6czNjcmV0');
  });

  it('scrape failure propagates and skips push', async () => {
    let postCount = 0;
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 500, text: async () => 'exporter crashed' }),
      post: async () => {
        postCount += 1;
        return { status: 204, text: async () => '' };
      },
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    await expect(
      svc.scrapeAndPush({
        targetIp: '10.0.0.1',
        port: 9100,
        metricsPath: '/metrics',
        protocol: 'http',
        timeout: 15,
        remoteWriteUrl: 'https://thanos.example/api/v1/write',
      }),
    ).rejects.toThrow(/HTTP 500/);
    expect(postCount).toBe(0);
  });

  it('push non-2xx returns failure result', async () => {
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
      post: async () => ({ status: 503, text: async () => 'thanos overloaded' }),
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    const result = await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
    });
    expect(result.result).toBe('failure');
    expect(result.metrics_pushed).toBe(0);
    expect(result.error).toContain('503');
  });

  it('keeps the body of a non-2xx push answer out of the returned error', async () => {
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
      post: async () => ({ status: 500, text: async () => 'distinctive-upstream-body' }),
    };
    const logger = new ContextLogger();
    const logged = vi.spyOn(logger, 'error').mockResolvedValue(undefined);
    const result = await build(fetcher, dnsTo('8.8.8.8'), identitySnappy, logger).scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
    });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('HTTP 500: distinctive-upstream-body'), { jobId: 'test' });
    expect(result.result).toBe('failure');
    expect(result.error).toMatch(/HTTP 500/);
    expect(result.error).not.toContain('distinctive-upstream-body');
  });

  it('push connection error returns failure result', async () => {
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
      post: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    const result = await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
    });
    expect(result.result).toBe('failure');
    expect(result.error?.toLowerCase()).toContain('connection');
  });

  it('empty scrape short-circuits with zero pushed (no dns, no post)', async () => {
    let postCount = 0;
    const dns = vi.fn(dnsTo('8.8.8.8'));
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => '' }),
      post: async () => {
        postCount += 1;
        return { status: 204, text: async () => '' };
      },
    };
    const svc = build(fetcher, dns, identitySnappy);
    const result = await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
      hostName: 'SW-empty',
    });
    expect(result).toEqual({ result: 'success', metrics_pushed: 0, host_name: 'SW-empty' });
    expect(postCount).toBe(0);
    expect(dns).not.toHaveBeenCalled();
  });

  it('remote-write SSRF block prevents push', async () => {
    let postCount = 0;
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
      post: async () => {
        postCount += 1;
        return { status: 204, text: async () => '' };
      },
    };
    const svc = build(fetcher, dnsTo('10.0.0.1'), identitySnappy);
    await expect(
      svc.scrapeAndPush({
        targetIp: '10.0.0.1',
        port: 9100,
        metricsPath: '/metrics',
        protocol: 'http',
        timeout: 15,
        remoteWriteUrl: 'https://attacker.example/api/v1/write',
      }),
    ).rejects.toThrow(/private\/reserved/);
    expect(postCount).toBe(0);
  });
  it('scrapeAndPush forwards drop filters so dropped series and labels never reach the remote-write body', async () => {
    const posted: Uint8Array[] = [];
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => UFM_TEXT }),
      post: async (_url, body) => {
        posted.push(body);
        return { status: 204, text: async () => '' };
      },
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    const result = await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
      dropSeriesWhere: [{ label: 'node_guid', value: '0x0000000000000000' }],
      dropLabels: ['sys_image_guid'],
    });
    expect(result.metrics_pushed).toBe(1);
    expect(posted).toHaveLength(1);
    const body = Buffer.from(posted[0]);
    expect(body.includes('sys_image_guid')).toBe(false);
    expect(body.includes('0x0000000000000000')).toBe(false);
    expect(body.includes('0x1111')).toBe(true);
  });

  it('drop_labels can strip the injected hostname label', async () => {
    const posted: Uint8Array[] = [];
    const fetcher: PrometheusFetcher = {
      get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
      post: async (_url, body) => {
        posted.push(body);
        return { status: 204, text: async () => '' };
      },
    };
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
    const result = await svc.scrapeAndPush({
      targetIp: '10.0.0.1',
      port: 9100,
      metricsPath: '/metrics',
      protocol: 'http',
      timeout: 15,
      remoteWriteUrl: 'https://thanos.example/api/v1/write',
      hostName: 'SW-42',
      dropLabels: ['hostname'],
    });
    expect(result.metrics_pushed).toBe(2);
    expect(result.host_name).toBe('SW-42');
    const body = Buffer.from(posted[0]);
    expect(body.includes('hostname')).toBe(false);
    expect(body.includes('SW-42')).toBe(false);
  });

  it('stamps every pushed sample with the single Date.now() read so samples carry the push time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_700_000_000_123);
    try {
      const posted: Uint8Array[] = [];
      const fetcher: PrometheusFetcher = {
        get: async () => ({ status: 200, text: async () => SCRAPE_TEXT }),
        post: async (_url, body) => {
          posted.push(body);
          return { status: 204, text: async () => '' };
        },
      };
      const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy);
      await svc.scrapeAndPush({
        targetIp: '10.0.0.1',
        port: 9100,
        metricsPath: '/metrics',
        protocol: 'http',
        timeout: 15,
        remoteWriteUrl: 'https://thanos.example/api/v1/write',
      });
      expect(countOccurrences(Buffer.from(posted[0]), Buffer.from(encodeVarint(1_700_000_000_123n)))).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('scrape target refusal', () => {
  const SCRAPE = { port: 9100, metricsPath: '/metrics' };

  function countingFetcher(): { fetcher: PrometheusFetcher; get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> } {
    const get = vi.fn(async () => ({ status: 200, text: async () => SCRAPE_TEXT }));
    const post = vi.fn(async () => ({ status: 204, text: async () => '' }));
    return { fetcher: { get, post }, get, post };
  }

  it('refuses an address held by this host without fetching', async () => {
    const { fetcher, get } = countingFetcher();
    const svc = build(fetcher, undefined, undefined, undefined, undefined, () => ['10.9.9.9']);
    const error = await svc.scrapeMetrics({ targetIp: '10.9.9.9', ...SCRAPE }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(error).toHaveProperty('message', 'target_ip is not an allowed scrape target');
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '012.0.0.1', '0.0.0.0', '169.254.169.254', '224.0.0.1', '255.255.255.255', 'localhost'])(
    'refuses %s on a direct service call without fetching',
    async (targetIp) => {
      const { fetcher, get } = countingFetcher();
      const error = await build(fetcher)
        .scrapeMetrics({ targetIp, ...SCRAPE })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PrometheusMonitoringError);
      expect(error).toHaveProperty('message', 'target_ip is not an allowed scrape target');
      expect(get).not.toHaveBeenCalled();
    },
  );

  it('refuses every target when the address source throws', async () => {
    const { fetcher, get } = countingFetcher();
    const svc = build(fetcher, undefined, undefined, undefined, undefined, () => {
      throw new Error('enumeration failed');
    });
    const error = await svc.scrapeMetrics({ targetIp: '10.0.0.1', ...SCRAPE }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(get).not.toHaveBeenCalled();
  });

  it('asks the address source on every call', async () => {
    const { fetcher } = countingFetcher();
    let own = '10.9.9.9';
    const svc = build(fetcher, undefined, undefined, undefined, undefined, () => [own]);
    await expect(svc.scrapeMetrics({ targetIp: '10.0.0.1', ...SCRAPE })).resolves.toBe(SCRAPE_TEXT);
    own = '10.0.0.1';
    await expect(svc.scrapeMetrics({ targetIp: '10.0.0.1', ...SCRAPE })).rejects.toBeInstanceOf(
      PrometheusMonitoringError,
    );
  });

  it('refuses a loopback target when no source is bound', async () => {
    const { fetcher, get } = countingFetcher();
    const svc = createPrometheusMonitoringService('test', undefined, fetcher);
    await expect(svc.scrapeMetrics({ targetIp: '127.0.0.1', ...SCRAPE })).rejects.toBeInstanceOf(
      PrometheusMonitoringError,
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('still scrapes an allowed private target', async () => {
    const { fetcher, get } = countingFetcher();
    const svc = build(fetcher, undefined, undefined, undefined, undefined, () => ['10.9.9.9']);
    await expect(svc.scrapeMetrics({ targetIp: '192.168.1.100', ...SCRAPE })).resolves.toBe(SCRAPE_TEXT);
    expect(get).toHaveBeenCalledWith('http://192.168.1.100:9100/metrics', 15);
  });

  it('makes no GET and no POST when scrapeAndPush gets a refused target', async () => {
    const { fetcher, get, post } = countingFetcher();
    const svc = build(fetcher, dnsTo('8.8.8.8'), identitySnappy, undefined, undefined, () => ['10.9.9.9']);
    for (const targetIp of ['127.0.0.1', '10.9.9.9']) {
      await expect(
        svc.scrapeAndPush({
          targetIp,
          ...SCRAPE,
          protocol: 'http',
          timeout: 15,
          remoteWriteUrl: 'https://thanos.example/api/v1/write',
        }),
      ).rejects.toBeInstanceOf(PrometheusMonitoringError);
    }
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
