import { describe, expect, it } from 'vitest';

import {
  PromqlAccessError,
  type PromqlAccessPolicy,
  assertPromqlQueryAllowed,
  canonicalizePromql,
  extractHostnamesFromQuery,
  findHostnameMatchers,
  maxQueryLookbackMs,
} from '../promql-access-validator';
import {
  BYPASS_1_MULTI_HOSTNAME_OR,
  BYPASS_2_NO_HOSTNAME_FILTER,
  BYPASS_3_NEGATIVE_MATCHER,
  BYPASS_4_SERIES_MATCH_PARAM,
  CONTROL_CHARACTER_SEPARATORS,
  type ThanosLiveResult,
  SECOND_SELECTOR,
  UNTERMINATED_STRING_QUERIES,
} from './fixtures/thanos-bypass-cases';

const SINGLE_OWNER_POLICY: PromqlAccessPolicy = {
  allowedHostnames: new Set(['2397']),
};

const MULTI_OWNER_POLICY: PromqlAccessPolicy = {
  allowedHostnames: new Set(['2397', '5000', '8123']),
};

function expectViolation(fn: () => void, kind: string): PromqlAccessError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(PromqlAccessError);
  const err = caught instanceof PromqlAccessError ? caught : undefined;
  expect(err).toBeDefined();
  if (!err) throw new Error('expected PromqlAccessError');
  expect(err.violation.kind).toBe(kind);
  return err;
}

function expectAllowed(fn: () => void): void {
  expect(fn).not.toThrow();
}

describe('Group 1 — confirmed bypass cases (live Thanos results)', () => {
  function describeBypassCase(fixture: ThanosLiveResult, fn: () => void) {
    it(`[${fixture.expectedViolationKind}] ${fixture.description}`, () => {
      const err = expectViolation(fn, fixture.expectedViolationKind);
      if (fixture.expectedViolatingHostname) {
        expect(err.violation).toMatchObject({ hostname: fixture.expectedViolatingHostname });
      }
      if (fixture.expectedNegativeOperator) {
        expect(err.violation).toMatchObject({ operator: fixture.expectedNegativeOperator });
      }
    });
  }

  describeBypassCase(BYPASS_1_MULTI_HOSTNAME_OR, () => {
    expect(BYPASS_1_MULTI_HOSTNAME_OR.thanosReturnedHostnames).toContain('2397');
    assertPromqlQueryAllowed(BYPASS_1_MULTI_HOSTNAME_OR.query ?? '', SINGLE_OWNER_POLICY);
  });

  describeBypassCase(BYPASS_2_NO_HOSTNAME_FILTER, () => {
    expect(BYPASS_2_NO_HOSTNAME_FILTER.thanosReturnedHostnames.length).toBeGreaterThanOrEqual(10);
    assertPromqlQueryAllowed(BYPASS_2_NO_HOSTNAME_FILTER.query ?? '', SINGLE_OWNER_POLICY);
  });

  describeBypassCase(BYPASS_3_NEGATIVE_MATCHER, () => {
    expect(BYPASS_3_NEGATIVE_MATCHER.thanosReturnedHostnames.length).toBeGreaterThanOrEqual(10);
    assertPromqlQueryAllowed(BYPASS_3_NEGATIVE_MATCHER.query ?? '', SINGLE_OWNER_POLICY);
  });

  describeBypassCase(BYPASS_4_SERIES_MATCH_PARAM, () => {
    expect(BYPASS_4_SERIES_MATCH_PARAM.thanosSeriesCount).toBe(2438);
    expect(BYPASS_4_SERIES_MATCH_PARAM.thanosReturnedHostnames).toEqual(['2028', '2397', '2823']);
    assertPromqlQueryAllowed(BYPASS_4_SERIES_MATCH_PARAM.matchSelectors?.[0] ?? '', SINGLE_OWNER_POLICY);
  });
});

describe('Group 2 — additional disallowed query shapes', () => {
  it('negative regex matcher !~ → negative_matcher', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname!~"0"}', SINGLE_OWNER_POLICY), 'negative_matcher');
  });

  it('open wildcard regex =~".*" → open_regex', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname=~".*"}', SINGLE_OWNER_POLICY), 'open_regex');
  });

  it('open partial regex =~"2397.*" → open_regex', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname=~"2397.*"}', SINGLE_OWNER_POLICY), 'open_regex');
  });

  it('capture group in regex =~"23(97|28)" → open_regex', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname=~"23(97|28)"}', SINGLE_OWNER_POLICY), 'open_regex');
  });

  it('selector with extra labels but no hostname → missing_hostname', () => {
    expectViolation(() => assertPromqlQueryAllowed('sum(metric{job="node"})', SINGLE_OWNER_POLICY), 'missing_hostname');
  });

  it('bare metric name with no label block → missing_hostname', () => {
    expectViolation(() => assertPromqlQueryAllowed('bare_metric_name', SINGLE_OWNER_POLICY), 'missing_hostname');
  });

  it('=~ with one owned + one disallowed alt → unauthorized_hostname', () => {
    const err = expectViolation(
      () => assertPromqlQueryAllowed('metric{hostname=~"2397|2028"}', SINGLE_OWNER_POLICY),
      'unauthorized_hostname',
    );
    expect(err.violation).toMatchObject({ hostname: '2028' });
  });

  it('nested aggregation with no hostname → missing_hostname', () => {
    expectViolation(
      () =>
        assertPromqlQueryAllowed(
          'histogram_quantile(0.95, rate(http_request_duration_seconds_bucket[5m]))',
          SINGLE_OWNER_POLICY,
        ),
      'missing_hostname',
    );
  });
});

describe('Group 3 — well-formed allowed queries (must not throw)', () => {
  it('exact equality match on owned id', () => {
    expectAllowed(() => assertPromqlQueryAllowed('metric{hostname="2397"}', MULTI_OWNER_POLICY));
  });

  it('regex equality with one owned alt', () => {
    expectAllowed(() => assertPromqlQueryAllowed('metric{hostname=~"2397"}', MULTI_OWNER_POLICY));
  });

  it('hostname combined with extra label filter', () => {
    expectAllowed(() => assertPromqlQueryAllowed('metric{hostname="2397",job="node"}', MULTI_OWNER_POLICY));
  });

  it('rate() wrapping an owned selector', () => {
    expectAllowed(() => assertPromqlQueryAllowed('rate(metric{hostname="2397"}[5m])', MULTI_OWNER_POLICY));
  });

  it('histogram_quantile with owned selector', () => {
    expectAllowed(() =>
      assertPromqlQueryAllowed(
        'histogram_quantile(0.95, sum by (le) (rate(metric_bucket{hostname="2397"}[5m])))',
        MULTI_OWNER_POLICY,
      ),
    );
  });

  it('binary division of two owned selectors', () => {
    expectAllowed(() =>
      assertPromqlQueryAllowed('metric_a{hostname="2397"} / metric_b{hostname="2397"}', MULTI_OWNER_POLICY),
    );
  });

  it('binary OR of two distinct owned hostnames', () => {
    expectAllowed(() =>
      assertPromqlQueryAllowed('metric{hostname="2397"} or metric{hostname="5000"}', MULTI_OWNER_POLICY),
    );
  });

  it('subquery with owned selector', () => {
    expectAllowed(() => assertPromqlQueryAllowed('rate(metric{hostname="2397"}[1m])[5m:30s]', MULTI_OWNER_POLICY));
  });

  it('double-quoted hostname with single-owner policy', () => {
    expectAllowed(() => assertPromqlQueryAllowed('metric{hostname="2397"}', SINGLE_OWNER_POLICY));
  });

  it('duplicate hostname matcher on same owned id', () => {
    expectAllowed(() => assertPromqlQueryAllowed('metric{hostname="2397", hostname="2397"}', MULTI_OWNER_POLICY));
  });

  it('uuid hostname literals are allowed', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const policy: PromqlAccessPolicy = { allowedHostnames: new Set([uuid]) };
    expectAllowed(() => assertPromqlQueryAllowed(`metric{hostname="${uuid}"}`, policy));
  });
});

describe('Group 4 — edge cases', () => {
  it('empty allowlist → any query with hostname is unauthorized_hostname', () => {
    const emptyPolicy: PromqlAccessPolicy = { allowedHostnames: new Set() };
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname="2397"}', emptyPolicy), 'unauthorized_hostname');
  });

  it('empty allowlist → query with no hostname is missing_hostname', () => {
    const emptyPolicy: PromqlAccessPolicy = { allowedHostnames: new Set() };
    expectViolation(() => assertPromqlQueryAllowed('count(metric)', emptyPolicy), 'missing_hostname');
  });

  it('empty query string → syntax_error', () => {
    expectViolation(() => assertPromqlQueryAllowed('', SINGLE_OWNER_POLICY), 'syntax_error');
  });

  it('whitespace-only query string → syntax_error', () => {
    expectViolation(() => assertPromqlQueryAllowed('   ', SINGLE_OWNER_POLICY), 'syntax_error');
  });

  it('whitespace around operator (metric{hostname = "2397"}) → accepted', () => {
    expectAllowed(() => assertPromqlQueryAllowed('metric{hostname = "2397"}', SINGLE_OWNER_POLICY));
  });

  it('mixed-case HOSTNAME label → missing_hostname (case-sensitive)', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{HOSTNAME="2397"}', SINGLE_OWNER_POLICY), 'missing_hostname');
  });

  it('zero-width space injected in hostname value → unauthorized_hostname', () => {
    expectViolation(
      () => assertPromqlQueryAllowed('metric{hostname="2397\u200b"}', SINGLE_OWNER_POLICY),
      'unauthorized_hostname',
    );
  });

  it('dotted regex alternative → open_regex even when the dotted value is allowlisted', () => {
    expectViolation(
      () => assertPromqlQueryAllowed('metric{hostname=~"rack.5"}', { allowedHostnames: new Set(['rack.5']) }),
      'open_regex',
    );
  });

  it('dotted regex alternative → open_regex on a match[] selector too', () => {
    expectViolation(
      () => assertPromqlQueryAllowed('{hostname=~"rack.5"}', { allowedHostnames: new Set(['rack.5']) }),
      'open_regex',
    );
  });

  it('trailing empty regex alternative (hostname=~"2397|") → open_regex', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname=~"2397|"}', SINGLE_OWNER_POLICY), 'open_regex');
  });

  it('leading empty regex alternative (hostname=~"|2397") → open_regex', () => {
    expectViolation(() => assertPromqlQueryAllowed('metric{hostname=~"|2397"}', SINGLE_OWNER_POLICY), 'open_regex');
  });

  it('adjacent groups (hostname=~"(2397|5000)(8123)") → open_regex', () => {
    expectViolation(
      () => assertPromqlQueryAllowed('metric{hostname=~"(2397|5000)(8123)"}', MULTI_OWNER_POLICY),
      'open_regex',
    );
  });
});

describe('Group 5 — match[] path', () => {
  describe('allowed selectors', () => {
    it('single owned hostname with =', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname="2397"}', MULTI_OWNER_POLICY));
    });

    it('regex with one owned alt', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"2397"}', MULTI_OWNER_POLICY));
    });

    it('regex with two owned alts', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"2397|5000"}', MULTI_OWNER_POLICY));
    });

    it('regex with parenthesized alternatives (Grafana default multi-select form)', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"(2397|5000)"}', MULTI_OWNER_POLICY));
    });

    it('regex with anchored parenthesized alternatives', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"^(2397|5000)$"}', MULTI_OWNER_POLICY));
    });

    it('regex with all three owned alts', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"2397|5000|8123"}', MULTI_OWNER_POLICY));
    });

    it('regex alts in reverse order → order independent', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"5000|2397"}', MULTI_OWNER_POLICY));
    });

    it('duplicate owned alt in regex → ok', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname=~"2397|2397"}', MULTI_OWNER_POLICY));
    });

    it('hostname with additional label filter', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{hostname="2397",job="node"}', MULTI_OWNER_POLICY));
    });

    it('__name__ combined with owned hostname regex', () => {
      expectAllowed(() => assertPromqlQueryAllowed('{__name__="metric",hostname=~"2397|5000"}', MULTI_OWNER_POLICY));
    });
  });

  describe('rejected selectors', () => {
    it('regex with one owned + one disallowed alt → unauthorized_hostname', () => {
      const err = expectViolation(
        () => assertPromqlQueryAllowed('{hostname=~"2397|2028"}', MULTI_OWNER_POLICY),
        'unauthorized_hostname',
      );
      expect(err.violation).toMatchObject({ hostname: '2028' });
    });

    it('regex with two owned + one disallowed alt → unauthorized_hostname', () => {
      const twoOwnerPolicy: PromqlAccessPolicy = { allowedHostnames: new Set(['2397', '5000']) };
      const err = expectViolation(
        () => assertPromqlQueryAllowed('{hostname=~"2397|5000|9999"}', twoOwnerPolicy),
        'unauthorized_hostname',
      );
      expect(err.violation).toMatchObject({ hostname: '9999' });
    });

    it('no hostname in selector → missing_hostname', () => {
      expectViolation(() => assertPromqlQueryAllowed('{__name__="metric"}', MULTI_OWNER_POLICY), 'missing_hostname');
    });

    it('negative = matcher → negative_matcher', () => {
      const err = expectViolation(
        () => assertPromqlQueryAllowed('{hostname!="0"}', MULTI_OWNER_POLICY),
        'negative_matcher',
      );
      expect(err.violation).toMatchObject({ operator: '!=' });
    });

    it('negative =~ matcher → negative_matcher', () => {
      const err = expectViolation(
        () => assertPromqlQueryAllowed('{hostname!~"2397"}', MULTI_OWNER_POLICY),
        'negative_matcher',
      );
      expect(err.violation).toMatchObject({ operator: '!~' });
    });

    it('regex with open wildcard alt → open_regex', () => {
      expectViolation(() => assertPromqlQueryAllowed('{hostname=~"2397|.*"}', MULTI_OWNER_POLICY), 'open_regex');
    });

    it('unauthorized = match → unauthorized_hostname', () => {
      const err = expectViolation(
        () => assertPromqlQueryAllowed('{hostname="2028"}', SINGLE_OWNER_POLICY),
        'unauthorized_hostname',
      );
      expect(err.violation).toMatchObject({ hostname: '2028' });
    });
  });

  describe('match[] array iteration — all entries must be validated', () => {
    it('two owned selectors both pass', () => {
      const selectors = ['{hostname="2397"}', '{hostname="5000"}'];
      for (const s of selectors) {
        expectAllowed(() => assertPromqlQueryAllowed(s, MULTI_OWNER_POLICY));
      }
    });

    it('first selector passes but second is unauthorized', () => {
      const first = '{hostname="2397"}';
      const second = '{hostname="2028"}';
      expectAllowed(() => assertPromqlQueryAllowed(first, SINGLE_OWNER_POLICY));
      expectViolation(() => assertPromqlQueryAllowed(second, SINGLE_OWNER_POLICY), 'unauthorized_hostname');
    });

    it('two multi-owned regex selectors both pass', () => {
      const selectors = ['{hostname=~"2397|5000"}', '{hostname=~"5000|8123"}'];
      for (const s of selectors) {
        expectAllowed(() => assertPromqlQueryAllowed(s, MULTI_OWNER_POLICY));
      }
    });
  });
});

describe('extractHostnamesFromQuery', () => {
  it('returns a single hostname from an equality matcher', () => {
    expect(extractHostnamesFromQuery('{hostname="2397"}')).toEqual(['2397']);
  });

  it('returns unique hostnames across selectors', () => {
    expect(extractHostnamesFromQuery('metric{hostname="2397"} or metric{hostname=~"2397|5000"}').sort()).toEqual([
      '2397',
      '5000',
    ]);
  });

  it('honours a custom hostname label', () => {
    expect(extractHostnamesFromQuery('metric{instance="2397"}', 'instance')).toEqual(['2397']);
  });
});

describe('maxQueryLookbackMs', () => {
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it('reports no lookback for a bare instant selector', () => {
    expect(maxQueryLookbackMs('metric{hostname="2397"}')).toBe(0);
  });

  it('reports the range of a range vector', () => {
    expect(maxQueryLookbackMs('max_over_time(metric{hostname="2397"}[30d])')).toBe(30 * DAY);
  });

  it('reports a compound duration', () => {
    expect(maxQueryLookbackMs('max_over_time(metric{hostname="2397"}[1h30m])')).toBe(HOUR + 30 * MINUTE);
  });

  it('reports an offset', () => {
    expect(maxQueryLookbackMs('metric{hostname="2397"} offset 30d')).toBe(30 * DAY);
  });

  it('ignores a negative offset, which reads forward', () => {
    expect(maxQueryLookbackMs('metric{hostname="2397"} offset -30d')).toBe(0);
  });

  it('sums an offset with the range it shifts', () => {
    expect(maxQueryLookbackMs('max_over_time(metric{hostname="2397"}[5m] offset 1h)')).toBe(HOUR + 5 * MINUTE);
  });

  it('sums a subquery range with its inner range vector', () => {
    expect(maxQueryLookbackMs('max_over_time(rate(metric{hostname="2397"}[5m])[30d:1m])')).toBe(30 * DAY + 5 * MINUTE);
  });

  it('takes the deepest branch, not the total, across sibling selectors', () => {
    expect(maxQueryLookbackMs('rate(a{hostname="2397"}[5m]) + rate(b{hostname="2397"}[1h])')).toBe(HOUR);
  });

  it('rejects the @ modifier, which no evaluation-time clamp can bound', () => {
    expect(() => maxQueryLookbackMs('metric{hostname="2397"} @ 1600000000')).toThrow(PromqlAccessError);
  });

  it('rejects the @ start() preprocessor', () => {
    expect(() => maxQueryLookbackMs('metric{hostname="2397"} @ start()')).toThrow(PromqlAccessError);
  });
});

describe('findHostnameMatchers', () => {
  it('returns every hostname matcher with splice offsets in document order', () => {
    const matchers = findHostnameMatchers('a{hostname="2397"} or b{hostname=~"5000|8123"}');
    expect(matchers.map((m) => [m.kind, m.value])).toEqual([
      ['eq', '2397'],
      ['eqr', '5000|8123'],
    ]);
    const second = matchers[1];
    expect(second).toBeDefined();
    if (!second) throw new Error('expected second matcher');
    const query = 'a{hostname="2397"} or b{hostname=~"5000|8123"}';
    expect(query.slice(second.operatorFrom, second.valueTo)).toBe('=~"5000|8123"');
  });

  it('offsets splice the operator+value and keep everything around them', () => {
    const query = `up{job="x", hostname = "2397"}`;
    const matcher = findHostnameMatchers(query)[0];
    expect(matcher).toBeDefined();
    if (!matcher) throw new Error('expected matcher');
    expect(query.slice(0, matcher.operatorFrom)).toBe('up{job="x", hostname');
    expect(query.slice(matcher.operatorFrom, matcher.valueTo)).toBe(' = "2397"');
    expect(query.slice(matcher.valueTo)).toBe('}');
  });

  it('honours a custom hostname label and skips other labels', () => {
    expect(findHostnameMatchers('metric{instance="2397"}', 'instance').map((m) => m.value)).toEqual(['2397']);
    expect(findHostnameMatchers('metric{instance="2397"}')).toEqual([]);
  });

  it('returns nothing for an unparseable query', () => {
    expect(findHostnameMatchers('up{hostname="2397"')).toEqual([]);
  });

  it('leaves negative matchers out of the positive rewriting set but still reports them', () => {
    const matchers = findHostnameMatchers('{hostname!="2397"}');
    expect(matchers.map((m) => m.kind)).toEqual(['neq']);
  });
});

describe('firstSyntaxErrorOffset via assertPromqlQueryAllowed', () => {
  it('reports the first error offset in the violation', () => {
    const err = expectViolation(() => assertPromqlQueryAllowed('up{hostname="2397"', SINGLE_OWNER_POLICY), 'syntax_error');
    expect(err.violation.kind).toBe('syntax_error');
    if (err.violation.kind !== 'syntax_error') throw new Error('unreachable');
    expect(err.violation.offset).toBeGreaterThan(0);
  });
});

describe('canonicalizePromql', () => {
  it('strips comments and trims', () => {
    expect(canonicalizePromql('up{hostname="2397"} # note\n')).toBe('up{hostname="2397"}');
    expect(canonicalizePromql('# lead\nup{hostname="2397"}')).toBe('up{hostname="2397"}');
  });

  it('keeps tokens apart where a comment stood', () => {
    expect(canonicalizePromql('sum(up{hostname="2397"}) # c\n+ 1')).toBe('sum(up{hostname="2397"})  \n+ 1');
  });

  it('keeps a hash inside a string literal', () => {
    const query = 'up{hostname="2397", job="a#b"}';
    expect(canonicalizePromql(query)).toBe(query);
  });

  it('keeps tab and line feed', () => {
    const query = 'sum(\n\tup{hostname="2397"}\n)';
    expect(canonicalizePromql(query)).toBe(query);
  });

  it('accepts CRLF line endings and forwards them as LF', () => {
    expect(canonicalizePromql('sum(\r\n  up{hostname="2397"}\r\n)')).toBe('sum(\n  up{hostname="2397"}\n)');
    expect(canonicalizePromql('up{hostname="2397"} # note\r\n')).toBe('up{hostname="2397"}');
    expect(canonicalizePromql('up{hostname="2397"} # note\r\n+ 1')).toBe('up{hostname="2397"}  \n+ 1');
  });

  it('reports offsets in the text the caller sent when CRLF precedes the error', () => {
    const control = 'sum(\r\n\r\n\r\n  up{hostname="2397"}\u000b)';
    const controlErr = expectViolation(() => canonicalizePromql(control), 'invalid_character');
    expect(controlErr.violation).toMatchObject({ offset: control.indexOf('\u000b') });
    expect(controlErr.message).toContain(`offset ${control.indexOf('\u000b')}.`);

    const syntax = 'sum(\r\n\r\n\r\n  up{hostname="2397"} +)';
    const syntaxErr = expectViolation(() => canonicalizePromql(syntax), 'syntax_error');
    expect(syntaxErr.violation).toMatchObject({ offset: syntax.indexOf(')', syntax.indexOf('+')) });
  });

  it('refuses a carriage return that does not precede a line feed', () => {
    expectViolation(() => canonicalizePromql('up{hostname="2397"} # a\r\r\nb'), 'invalid_character');
    expectViolation(() => canonicalizePromql('up{hostname="2397"}\r'), 'invalid_character');
  });

  it('is idempotent', () => {
    const once = canonicalizePromql('up{hostname="2397"} # a\n + # b\n up{hostname="2397"}');
    expect(canonicalizePromql(once)).toBe(once);
  });

  it('refuses an empty query and a query holding only a comment', () => {
    expectViolation(() => canonicalizePromql('   '), 'syntax_error');
    expectViolation(() => canonicalizePromql('# nothing'), 'syntax_error');
  });

  it('refuses unterminated strings', () => {
    for (const query of UNTERMINATED_STRING_QUERIES) {
      expectViolation(() => canonicalizePromql(query), 'syntax_error');
      expectViolation(() => assertPromqlQueryAllowed(query, SINGLE_OWNER_POLICY), 'syntax_error');
    }
  });

  it('reports the offset of a refused control character', () => {
    const err = expectViolation(() => canonicalizePromql('up # a\u000bb'), 'invalid_character');
    expect(err.violation).toMatchObject({ offset: 6 });
  });

  describe.each(CONTROL_CHARACTER_SEPARATORS)('with $name', ({ separator }) => {
    const long = `up{hostname="2397"}[7d] # c${separator}`;

    it('refuses control characters', () => {
      expectViolation(() => canonicalizePromql(`1 #${separator}${SECOND_SELECTOR}`), 'invalid_character');
    });

    it('refuses control characters in the access check', () => {
      expectViolation(
        () => assertPromqlQueryAllowed(`1 #${separator}${SECOND_SELECTOR}`, SINGLE_OWNER_POLICY),
        'invalid_character',
      );
    });

    it('refuses control characters in the lookback computation', () => {
      expectViolation(() => maxQueryLookbackMs(`sum_over_time(${long}x\n)`), 'invalid_character');
    });

    it('refuses control characters inside a string literal', () => {
      expectViolation(() => canonicalizePromql(`up{hostname="2397${separator}"}`), 'invalid_character');
    });
  });
});

describe('lookback of commented queries', () => {
  it('counts a range that follows a comment', () => {
    expect(maxQueryLookbackMs('sum_over_time(up{hostname="2397"}[7d]) # note\n')).toBe(7 * 86_400_000);
    expect(maxQueryLookbackMs('# note\nsum_over_time(up{hostname="2397"}[7d])')).toBe(7 * 86_400_000);
  });
});
