// Pins line skipping and label decoding of the Prometheus text parser.
import { describe, expect, it } from 'vitest';

import { parsePrometheusText } from '../prometheus-text-parser';

describe('parsePrometheusText', () => {
  it('skips comments, blank lines, malformed lines and unparseable values', () => {
    const text = ['# HELP x', '', '{job="a"} 1', '9bad 1', 'no_value', 'm_nan_word abc', 'm_ok 2'].join('\n');
    expect(parsePrometheusText(text)).toEqual([{ name: 'm_ok', labels: { __name__: 'm_ok' }, value: 2 }]);
  });

  it('decodes escaped quotes and keeps special float values and timestamps', () => {
    const text = 'm{a="x\\"y",b=""} +Inf 1700000000\nm2 NaN';
    const [first, second] = parsePrometheusText(text);
    expect(first).toEqual({ name: 'm', labels: { __name__: 'm', a: 'x"y', b: '' }, value: Infinity });
    expect(second?.value).toBeNaN();
  });
});
